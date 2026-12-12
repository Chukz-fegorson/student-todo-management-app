require("dotenv").config();
const express = require("express");
const cors = require("cors");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const pool = require("./db");
const { createIndexIfColumnsExist } = require("./schemaUtils");
const {
  bootstrapCommerceFeedSchema,
  registerCommerceFeedRoutes,
} = require("./commerceFeed");
const { registerParentRoutes } = require("./parentRoutes");
const { registerAdminRoutes } = require("./adminRoutes");

// This file is the main StudyFlow API server.
// Think of it as the "school principal" that coordinates auth, tasks,
// meetings, chat, notifications, and analytics.
const app = express();

const ROLE = Object.freeze({
  STUDENT: "student",
  PARENT: "parent",
  SCHOOL: "school",
  STATE: "state",
  FEDERAL: "federal",
  ADMIN: "admin",
});

const STATUS = Object.freeze({
  TODO: "Todo",
  IN_PROGRESS: "In Progress",
  SUBMITTED: "Submitted",
  GRADED: "Graded",
  DONE: "Done",
});

const ACTIVE_STATUSES = new Set([
  STATUS.TODO,
  STATUS.IN_PROGRESS,
  STATUS.SUBMITTED,
]);

const VALID_ROLES = new Set(Object.values(ROLE));
const VALID_STATUSES = new Set([
  STATUS.TODO,
  STATUS.IN_PROGRESS,
  STATUS.SUBMITTED,
  STATUS.GRADED,
  STATUS.DONE,
]);
const VALID_PRIORITIES = new Set(["Low", "Medium", "High"]);
const VALID_CATEGORIES = new Set([
  "Assignment",
  "Homework",
  "Project",
  "Reading",
  "Revision",
  "Test/Exam",
  "Other",
]);
const COURSE_OWNER_ROLES = new Set([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]);
const ASSESSMENT_TYPES = new Set([
  "assignment",
  "test",
  "project",
  "exam",
  "practice",
]);
const QUESTION_TYPES = new Set(["mcq_single", "short_text"]);
const COURSE_PRICING_TYPES = new Set(["free", "paid", "bundle"]);
const COURSE_ENROLLMENT_STATUS = new Set([
  "active",
  "pending_payment",
  "pending_confirmation",
  "rejected",
]);

const GRADE_SCORE_MAP = Object.freeze({
  "A+": 100,
  A: 95,
  "A-": 90,
  "B+": 85,
  B: 80,
  "B-": 75,
  "C+": 70,
  C: 65,
  "C-": 60,
  D: 50,
  F: 30,
});

const DEFAULT_REMINDER_OFFSETS = [30, 10, 5];
const JWT_SECRET = String(process.env.JWT_SECRET || "").trim();
const TOKEN_EXPIRES_IN = process.env.JWT_EXPIRES_IN || "7d";
const JITSI_BASE_URL = (
  process.env.JITSI_BASE_URL || "https://meet.jit.si"
).replace(/\/+$/, "");
const AUTH_RATE_WINDOW_MS = Math.max(
  10000,
  Number(process.env.AUTH_RATE_WINDOW_MS) || 15 * 60 * 1000
);
const AUTH_RATE_MAX_ATTEMPTS = Math.max(
  3,
  Number(process.env.AUTH_RATE_MAX_ATTEMPTS) || 10
);
const RESET_PASSWORD_TOKEN_TTL_MINUTES = Math.max(
  5,
  Number(process.env.RESET_PASSWORD_TOKEN_TTL_MINUTES) || 30
);
const AUTH_DEBUG_RESET = String(process.env.AUTH_DEBUG_RESET || "")
  .trim()
  .toLowerCase() === "true";
const APP_BASE_URL = (
  process.env.APP_BASE_URL ||
  process.env.FRONTEND_URL ||
  "http://localhost:5173"
).replace(/\/+$/, "");

const NON_STUDENT_SIGNUP_ENV_BY_ROLE = Object.freeze({
  [ROLE.SCHOOL]: "SCHOOL_SIGNUP_KEY",
  [ROLE.STATE]: "STATE_SIGNUP_KEY",
  [ROLE.FEDERAL]: "FEDERAL_SIGNUP_KEY",
});

const ROLE_SIGNUP_LABELS = Object.freeze({
  [ROLE.SCHOOL]: "School",
  [ROLE.STATE]: "State ministry",
  [ROLE.FEDERAL]: "Federal ministry",
});

if (!JWT_SECRET) {
  throw new Error("Missing JWT_SECRET in server/.env");
}

const makeId = () => crypto.randomUUID();
const nowIso = () => new Date().toISOString();
const authFailureWindow = new Map();

// Small normalizers keep input clean before we touch database logic.
function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeOptionalText(value) {
  const text = normalizeText(value);
  return text || null;
}

function normalizeActionClientKey(value) {
  const text = normalizeText(value)
    .toLowerCase()
    .replace(/[^a-z0-9:_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  return text ? text.slice(0, 180) : null;
}

function deriveActionClientKey({ userId, meetingId, title, dueAt }) {
  const base = [
    userId || "unknown-user",
    meetingId || "no-meeting",
    normalizeText(title).toLowerCase(),
    dueAt || "no-due",
  ].join("|");
  const digest = crypto.createHash("sha1").update(base).digest("hex").slice(0, 24);
  return `ai-${digest}`;
}

function normalizeEmail(value) {
  return normalizeText(value).toLowerCase();
}

async function hashPassword(plainPassword) {
  return bcrypt.hash(plainPassword, 10);
}

async function verifyPassword(plainPassword, passwordHash) {
  return bcrypt.compare(plainPassword, passwordHash);
}

function getRequiredSignupKey(role) {
  // Non-student roles need invite keys from environment config.
  const envName = NON_STUDENT_SIGNUP_ENV_BY_ROLE[role];
  if (!envName) return null;
  const key = normalizeText(process.env[envName]);
  return key || null;
}

async function validatePrivilegedSignupKey(role, providedKey, {
  stateName = null,
  schoolId = null,
  requestIp = null,
} = {}) {
  if (role === ROLE.STUDENT || role === ROLE.PARENT || role === ROLE.ADMIN) {
    return { ok: true };
  }

  const normalizedProvidedKey = normalizeText(providedKey);
  const roleLabel = ROLE_SIGNUP_LABELS[role] || "Privileged";

  // 1. Try a database-backed signup key first.
  if (normalizedProvidedKey) {
    const keyHash = crypto
      .createHash("sha256")
      .update(normalizedProvidedKey)
      .digest("hex");

    const keyResult = await pool.query(
      `
        SELECT *
        FROM sf_signup_keys
        WHERE key_hash = $1
          AND role = $2
          AND revoked_at IS NULL
          AND (expires_at IS NULL OR expires_at > NOW())
          AND (max_uses IS NULL OR use_count < max_uses)
      `,
      [keyHash, role]
    );

    const dbKey = keyResult.rows[0];
    if (dbKey) {
      // Scope checks.
      if (role === ROLE.STATE && dbKey.state_name) {
        const providedState = normalizeText(stateName).toLowerCase();
        if (providedState !== dbKey.state_name.toLowerCase()) {
          return {
            ok: false,
            error: `${roleLabel} signup key is not valid for this state`,
          };
        }
      }
      if (role === ROLE.SCHOOL && dbKey.school_id) {
        if (schoolId !== dbKey.school_id) {
          return {
            ok: false,
            error: `${roleLabel} signup key is not valid for this school`,
          };
        }
      }

      return { ok: true, signupKeyId: dbKey.id, requestIp };
    }
  }

  // 2. Fallback to environment-based shared keys (legacy / pilot mode).
  const requiredKey = getRequiredSignupKey(role);

  if (!requiredKey) {
    return {
      ok: false,
      error: `${roleLabel} signup is disabled. Contact an administrator.`,
    };
  }

  if (requiredKey !== normalizedProvidedKey) {
    return {
      ok: false,
      error: `${roleLabel} signup key is invalid`,
    };
  }

  return { ok: true };
}

function buildAuthRateLimitKey(req, email) {
  // Rate-limit key = caller IP + email, so brute-force attempts are contained.
  const forwardedHeader = normalizeText(req.headers["x-forwarded-for"]);
  const forwardedIp = forwardedHeader.split(",")[0]?.trim();
  const ip = forwardedIp || req.ip || req.socket?.remoteAddress || "unknown";
  const normalizedEmail = normalizeEmail(email || "") || "unknown";
  return `${String(ip).toLowerCase()}|${normalizedEmail}`;
}

function pruneAuthFailureWindow(nowTs) {
  if (authFailureWindow.size < 2000) return;

  for (const [key, value] of authFailureWindow.entries()) {
    if (value.expiresAt <= nowTs) authFailureWindow.delete(key);
  }
}

function getAuthRateLimitState(key) {
  // Returns whether login is blocked and how long until retry window resets.
  const nowTs = Date.now();
  pruneAuthFailureWindow(nowTs);

  const existing = authFailureWindow.get(key);
  if (!existing || existing.expiresAt <= nowTs) {
    const next = {
      count: 0,
      expiresAt: nowTs + AUTH_RATE_WINDOW_MS,
    };
    authFailureWindow.set(key, next);
    return {
      blocked: false,
      remaining: AUTH_RATE_MAX_ATTEMPTS,
      retryAfterMs: AUTH_RATE_WINDOW_MS,
    };
  }

  if (existing.count >= AUTH_RATE_MAX_ATTEMPTS) {
    return {
      blocked: true,
      remaining: 0,
      retryAfterMs: Math.max(0, existing.expiresAt - nowTs),
    };
  }

  return {
    blocked: false,
    remaining: Math.max(0, AUTH_RATE_MAX_ATTEMPTS - existing.count),
    retryAfterMs: Math.max(0, existing.expiresAt - nowTs),
  };
}

function recordAuthFailure(key) {
  const nowTs = Date.now();
  const existing = authFailureWindow.get(key);
  if (!existing || existing.expiresAt <= nowTs) {
    authFailureWindow.set(key, {
      count: 1,
      expiresAt: nowTs + AUTH_RATE_WINDOW_MS,
    });
    return;
  }

  existing.count += 1;
  authFailureWindow.set(key, existing);
}

function clearAuthFailures(key) {
  authFailureWindow.delete(key);
}

function rejectTooManyAttempts(res, retryAfterMs) {
  const retryAfterSeconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
  res.setHeader("Retry-After", String(retryAfterSeconds));
  return res.status(429).json({
    error: `Too many attempts. Try again in about ${retryAfterSeconds} second(s).`,
  });
}

function normalizeRole(value) {
  const role = normalizeText(value).toLowerCase();
  return VALID_ROLES.has(role) ? role : null;
}

function normalizeStatus(value, fallback = STATUS.TODO) {
  const status = normalizeText(value);
  return VALID_STATUSES.has(status) ? status : fallback;
}

function canonicalStatus(status) {
  return status === STATUS.DONE ? STATUS.GRADED : status;
}

function isSubmittedStatus(status) {
  return canonicalStatus(status) === STATUS.SUBMITTED;
}

function isAllowedCreateStatus(status) {
  const next = canonicalStatus(status);
  return ACTIVE_STATUSES.has(next);
}

function canTransitionStatus(actorRole, fromStatus, toStatus) {
  const from = canonicalStatus(fromStatus);
  const to = canonicalStatus(toStatus);

  if (from === to) return true;
  if (to === STATUS.GRADED) return false;
  if (from === STATUS.GRADED) return false;
  if (!ACTIVE_STATUSES.has(from) || !ACTIVE_STATUSES.has(to)) return false;

  if (actorRole === ROLE.STUDENT) {
    if (from === STATUS.TODO) {
      return to === STATUS.IN_PROGRESS || to === STATUS.SUBMITTED;
    }
    if (from === STATUS.IN_PROGRESS) {
      return to === STATUS.TODO || to === STATUS.SUBMITTED;
    }
    if (from === STATUS.SUBMITTED) {
      return to === STATUS.IN_PROGRESS;
    }
    return false;
  }

  return true;
}

function normalizePriority(value, fallback = "Medium") {
  const priority = normalizeText(value);
  return VALID_PRIORITIES.has(priority) ? priority : fallback;
}

function normalizeCategory(value, fallback = "Assignment") {
  const category = normalizeText(value);
  return VALID_CATEGORIES.has(category) ? category : fallback;
}

function normalizeProgress(value, status, fallback = 0) {
  const normalizedStatus = canonicalStatus(status);
  if (normalizedStatus === STATUS.SUBMITTED || normalizedStatus === STATUS.GRADED) {
    return 100;
  }

  const candidate =
    value === undefined || value === null || value === ""
      ? fallback
      : Number(value);
  if (!Number.isFinite(candidate)) return Math.max(0, Math.min(100, fallback));
  return Math.max(0, Math.min(100, Math.round(candidate)));
}

function normalizeReminderOffsets(value, fallback = DEFAULT_REMINDER_OFFSETS) {
  if (!Array.isArray(value)) return [...fallback];
  const parsed = value
    .map((entry) => Number(entry))
    .filter((entry) => Number.isFinite(entry) && entry > 0 && entry <= 24 * 60)
    .map((entry) => Math.round(entry));
  if (!parsed.length) return [...fallback];
  return Array.from(new Set(parsed)).sort((a, b) => b - a);
}

function parseOptionalDeadline(value) {
  if (value === undefined) return undefined;
  const normalized = normalizeOptionalText(value);
  if (!normalized) return null;
  const dt = new Date(normalized);
  if (Number.isNaN(dt.getTime())) return "invalid";
  return dt.toISOString();
}

function gradeToScore(grade) {
  if (!grade) return null;
  return GRADE_SCORE_MAP[grade] ?? null;
}

function computeEffectiveProgress(progress, grade) {
  const safeProgress = Number.isFinite(Number(progress)) ? Number(progress) : 0;
  const score = gradeToScore(grade);
  if (score === null) return Math.round(safeProgress);
  return Math.round(safeProgress * 0.4 + score * 0.6);
}

function mapUser(row, options = {}) {
  const includeBankDetails = options.includeBankDetails === true;
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role,
    status: row.status || "active",
    schoolId: row.school_id || null,
    schoolName: row.school_name || null,
    stateName: row.state_name || row.school_state_name || null,
    lgaName: row.lga_name || row.school_lga_name || null,
    grade: row.grade_level || null,
    bio: row.bio || "",
    avatarUrl: row.avatar_url || "",
    phone: row.phone || "",
    dateOfBirth: row.date_of_birth || null,
    gender: row.gender || "",
    addressLine: row.address_line || "",
    guardianName: row.guardian_name || "",
    bankName: includeBankDetails ? row.bank_name || "" : "",
    bankAccountName: includeBankDetails ? row.bank_account_name || "" : "",
    bankAccountNumber: includeBankDetails ? row.bank_account_number || "" : "",
    isIdentityVerified: Boolean(row.is_identity_verified),
    createdAt: row.created_at || null,
  };
}

function mapTask(row) {
  const offsets = normalizeReminderOffsets(row.reminder_offsets);
  return {
    id: row.id,
    studentId: row.student_id,
    studentName: row.student_name || null,
    schoolId: row.student_school_id || null,
    schoolName: row.school_name || null,
    stateName: row.student_state_name || null,
    lgaName: row.student_lga_name || null,
    createdByUserId: row.created_by_user_id,
    title: row.title,
    description: row.description || "",
    category: row.category,
    priority: row.priority,
    status: canonicalStatus(row.status),
    deadline: row.deadline,
    progress: Number(row.progress) || 0,
    learningSummary: row.learning_summary || "",
    grade: row.grade || null,
    gradeFeedback: row.grade_feedback || "",
    gradedAt: row.graded_at || null,
    gradedByUserId: row.graded_by_user_id || null,
    reminderOffsets: offsets,
    source: row.source || "self",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeCourseOwnerRole(value, fallback = ROLE.SCHOOL) {
  const role = normalizeText(value).toLowerCase();
  return COURSE_OWNER_ROLES.has(role) ? role : fallback;
}

function normalizeAssessmentType(value, fallback = "practice") {
  const type = normalizeText(value).toLowerCase();
  return ASSESSMENT_TYPES.has(type) ? type : fallback;
}

function normalizeQuestionType(value, fallback = "mcq_single") {
  const type = normalizeText(value).toLowerCase();
  return QUESTION_TYPES.has(type) ? type : fallback;
}

function normalizeCoursePricingType(value, fallback = "free") {
  const type = normalizeText(value).toLowerCase();
  return COURSE_PRICING_TYPES.has(type) ? type : fallback;
}

function normalizeCourseEnrollmentStatus(value, fallback = "active") {
  const status = normalizeText(value).toLowerCase();
  return COURSE_ENROLLMENT_STATUS.has(status) ? status : fallback;
}

function gradePointFromPercent(percent, scale = "ng_5") {
  const score = Number(percent) || 0;
  if (scale === "us_4") {
    if (score >= 93) return 4;
    if (score >= 90) return 3.7;
    if (score >= 87) return 3.3;
    if (score >= 83) return 3;
    if (score >= 80) return 2.7;
    if (score >= 77) return 2.3;
    if (score >= 73) return 2;
    if (score >= 70) return 1.7;
    if (score >= 67) return 1.3;
    if (score >= 65) return 1;
    return 0;
  }

  // Nigerian 5-point system.
  if (score >= 70) return 5;
  if (score >= 60) return 4;
  if (score >= 50) return 3;
  if (score >= 45) return 2;
  if (score >= 40) return 1;
  return 0;
}

function normalizeBoundedInteger(value, fallback, min, max) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.round(parsed)));
}

function mapCourse(row) {
  return {
    id: row.id,
    title: row.title,
    description: row.description || "",
    category: row.category || "General",
    level: row.level || "",
    ownerRole: row.owner_role,
    createdByUserId: row.created_by_user_id,
    createdByName: row.created_by_name || null,
    schoolId: row.school_id || null,
    schoolName: row.school_name || null,
    stateName: row.state_name || null,
    creditUnits: Number(row.credit_units || 3),
    pricingType: row.pricing_type || "free",
    priceKobo: Number(row.price_kobo || 0),
    priceNaira: Number(row.price_kobo || 0) / 100,
    isPublished: Boolean(row.is_published),
    hasEnrollments: Boolean(row.has_enrollments),
    moduleCount: Number(row.module_count || 0),
    assessmentCount: Number(row.assessment_count || 0),
    enrolledCount: Number(row.enrolled_count || 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapCourseModule(row) {
  return {
    id: row.id,
    courseId: row.course_id,
    title: row.title,
    content: row.content || "",
    moduleOrder: Number(row.module_order || 0),
    createdByUserId: row.created_by_user_id || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapCourseAssessment(row) {
  return {
    id: row.id,
    courseId: row.course_id,
    moduleId: row.module_id || null,
    title: row.title,
    instructions: row.instructions || "",
    assessmentType: row.assessment_type,
    durationMinutes: Number(row.duration_minutes || 30),
    passMark: Number(row.pass_mark || 50),
    attemptsAllowed: Number(row.attempts_allowed || 1),
    weightPercent: Number(row.weight_percent || 0),
    dueAt: row.due_at || null,
    isPublished: Boolean(row.is_published),
    createdByUserId: row.created_by_user_id || null,
    questionCount: Number(row.question_count || 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapAssessmentQuestion(row, options = {}) {
  const includeAnswer = options.includeAnswer === true;
  return {
    id: row.id,
    assessmentId: row.assessment_id,
    questionOrder: Number(row.question_order || 0),
    prompt: row.prompt,
    questionType: row.question_type,
    options: Array.isArray(row.options_json) ? row.options_json : [],
    points: Number(row.points || 1),
    correctAnswer: includeAnswer ? row.correct_answer_text || "" : undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapCourseAttempt(row) {
  return {
    id: row.id,
    courseId: row.course_id,
    assessmentId: row.assessment_id,
    assessmentTitle: row.assessment_title || null,
    studentId: row.student_id,
    studentName: row.student_name || null,
    score: Number(row.score || 0),
    maxScore: Number(row.max_score || 0),
    percent: Number(row.percent || 0),
    passed: Boolean(row.passed),
    feedback: row.feedback || "",
    answers:
      row.answers_json && typeof row.answers_json === "object" ? row.answers_json : {},
    submittedAt: row.submitted_at || row.created_at || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function buildCourseScopeClauses(actor, params, courseAlias = "c") {
  if (actor.role === ROLE.FEDERAL) return [];

  if (actor.role === ROLE.STATE) {
    if (!actor.state_name) return ["1=0"];
    params.push(actor.state_name.toLowerCase());
    const stateIdx = params.length;
    return [
      `(
        LOWER(COALESCE(${courseAlias}.state_name, '')) = $${stateIdx}
        OR ${courseAlias}.owner_role = 'federal'
      )`,
    ];
  }

  if (actor.role === ROLE.SCHOOL) {
    const clauses = [];
    if (actor.school_id) {
      params.push(actor.school_id);
      clauses.push(`${courseAlias}.school_id = $${params.length}`);
    }
    if (actor.state_name) {
      params.push(actor.state_name.toLowerCase());
      clauses.push(
        `(LOWER(COALESCE(${courseAlias}.state_name, '')) = $${params.length} AND ${courseAlias}.owner_role = 'state')`
      );
    }
    clauses.push(`${courseAlias}.owner_role = 'federal'`);
    return clauses.length ? [`(${clauses.join(" OR ")})`] : ["1=0"];
  }

  if (actor.role === ROLE.STUDENT) {
    params.push(actor.id);
    const actorIdIdx = params.length;
    const scopeClauses = [`${courseAlias}.owner_role = 'federal'`];

    if (actor.school_id) {
      params.push(actor.school_id);
      scopeClauses.push(
        `(${courseAlias}.school_id = $${params.length} AND ${courseAlias}.owner_role = 'school')`
      );
    }

    if (actor.state_name) {
      params.push(actor.state_name.toLowerCase());
      scopeClauses.push(
        `(LOWER(COALESCE(${courseAlias}.state_name, '')) = $${params.length} AND ${courseAlias}.owner_role = 'state')`
      );
    }

    return [
      `(
        EXISTS (
          SELECT 1
          FROM sf_course_enrollments ce
          WHERE ce.course_id = ${courseAlias}.id
            AND ce.student_id = $${actorIdIdx}
        )
        OR (
          NOT EXISTS (
            SELECT 1 FROM sf_course_enrollments ce2 WHERE ce2.course_id = ${courseAlias}.id
          )
          AND (${scopeClauses.join(" OR ")})
        )
      )`,
    ];
  }

  return ["1=0"];
}

function buildOwnerScopeClauses(actor, params, alias = "c") {
  if (actor.role === ROLE.FEDERAL) return [];

  if (actor.role === ROLE.STATE) {
    if (!actor.state_name) return ["1=0"];
    params.push(actor.state_name.toLowerCase());
    const stateIdx = params.length;
    return [
      `(
        LOWER(COALESCE(${alias}.state_name, '')) = $${stateIdx}
        OR ${alias}.owner_role = 'federal'
      )`,
    ];
  }

  if (actor.role === ROLE.SCHOOL) {
    const clauses = [`${alias}.owner_role = 'federal'`];
    if (actor.school_id) {
      params.push(actor.school_id);
      clauses.push(
        `(${alias}.owner_role = 'school' AND ${alias}.school_id = $${params.length})`
      );
    }
    if (actor.state_name) {
      params.push(actor.state_name.toLowerCase());
      clauses.push(
        `(${alias}.owner_role = 'state' AND LOWER(COALESCE(${alias}.state_name, '')) = $${params.length})`
      );
    }
    return [`(${clauses.join(" OR ")})`];
  }

  if (actor.role === ROLE.STUDENT) {
    const clauses = [`${alias}.owner_role = 'federal'`];
    if (actor.school_id) {
      params.push(actor.school_id);
      clauses.push(
        `(${alias}.owner_role = 'school' AND ${alias}.school_id = $${params.length})`
      );
    }
    if (actor.state_name) {
      params.push(actor.state_name.toLowerCase());
      clauses.push(
        `(${alias}.owner_role = 'state' AND LOWER(COALESCE(${alias}.state_name, '')) = $${params.length})`
      );
    }
    return [`(${clauses.join(" OR ")})`];
  }

  return ["1=0"];
}

function canAccessCourse(actor, courseRow) {
  if (!actor || !courseRow) return false;
  if (actor.role === ROLE.FEDERAL) return true;

  if (actor.role === ROLE.STATE) {
    if (courseRow.owner_role === ROLE.FEDERAL) return true;
    if (!actor.state_name || !courseRow.state_name) return false;
    return actor.state_name.toLowerCase() === courseRow.state_name.toLowerCase();
  }

  if (actor.role === ROLE.SCHOOL) {
    if (courseRow.owner_role === ROLE.FEDERAL) return true;
    if (
      courseRow.owner_role === ROLE.STATE &&
      actor.state_name &&
      courseRow.state_name
    ) {
      return actor.state_name.toLowerCase() === courseRow.state_name.toLowerCase();
    }
    return actor.school_id && courseRow.school_id && actor.school_id === courseRow.school_id;
  }

  if (actor.role === ROLE.STUDENT) {
    if (courseRow.owner_role === ROLE.FEDERAL) return true;
    if (
      courseRow.owner_role === ROLE.SCHOOL &&
      actor.school_id &&
      courseRow.school_id &&
      actor.school_id === courseRow.school_id
    ) {
      return true;
    }
    if (
      courseRow.owner_role === ROLE.STATE &&
      actor.state_name &&
      courseRow.state_name
    ) {
      return actor.state_name.toLowerCase() === courseRow.state_name.toLowerCase();
    }
    return false;
  }

  return false;
}

function canManageCourse(actor, courseRow) {
  if (!actor || !courseRow) return false;
  if (!COURSE_OWNER_ROLES.has(actor.role)) return false;
  if (actor.role === ROLE.FEDERAL) return true;

  if (actor.role === ROLE.STATE) {
    if (courseRow.owner_role === ROLE.FEDERAL) return false;
    if (!actor.state_name || !courseRow.state_name) return false;
    return actor.state_name.toLowerCase() === courseRow.state_name.toLowerCase();
  }

  if (actor.role === ROLE.SCHOOL) {
    return (
      courseRow.owner_role === ROLE.SCHOOL &&
      actor.school_id &&
      courseRow.school_id &&
      actor.school_id === courseRow.school_id
    );
  }

  return false;
}

function mapCourseBundle(row) {
  return {
    id: row.id,
    title: row.title,
    description: row.description || "",
    ownerRole: row.owner_role,
    schoolId: row.school_id || null,
    schoolName: row.school_name || null,
    stateName: row.state_name || null,
    discountPercent: Number(row.discount_percent || 0),
    priceKobo: Number(row.price_kobo || 0),
    priceNaira: Number(row.price_kobo || 0) / 100,
    isPublished: Boolean(row.is_published),
    coursesCount: Number(row.courses_count || 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function canManageBundle(actor, bundleRow) {
  if (!actor || !bundleRow) return false;
  if (!COURSE_OWNER_ROLES.has(actor.role)) return false;
  if (actor.role === ROLE.FEDERAL) return true;

  if (actor.role === ROLE.STATE) {
    if (bundleRow.owner_role === ROLE.FEDERAL) return false;
    if (!actor.state_name || !bundleRow.state_name) return false;
    return actor.state_name.toLowerCase() === bundleRow.state_name.toLowerCase();
  }

  if (actor.role === ROLE.SCHOOL) {
    return (
      bundleRow.owner_role === ROLE.SCHOOL &&
      actor.school_id &&
      bundleRow.school_id &&
      actor.school_id === bundleRow.school_id
    );
  }

  return false;
}

function signToken(userId) {
  return jwt.sign({ id: userId }, JWT_SECRET, { expiresIn: TOKEN_EXPIRES_IN });
}

function hashResetToken(token) {
  return crypto.createHash("sha256").update(String(token || "")).digest("hex");
}

function makeParentLinkCode(length = 8) {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let idx = 0; idx < length; idx += 1) {
    code += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return code;
}

function computeAgeFromDob(value) {
  if (!value) return null;
  const dob = new Date(value);
  if (Number.isNaN(dob.getTime())) return null;
  const now = new Date();
  let age = now.getUTCFullYear() - dob.getUTCFullYear();
  const monthDiff = now.getUTCMonth() - dob.getUTCMonth();
  if (
    monthDiff < 0 ||
    (monthDiff === 0 && now.getUTCDate() < dob.getUTCDate())
  ) {
    age -= 1;
  }
  return age;
}

function isUnder18Dob(value) {
  const age = computeAgeFromDob(value);
  if (!Number.isFinite(age)) return false;
  return age < 18;
}

function buildStudentScopeClauses(actor, params, userAlias = "u") {
  if (actor.role === ROLE.FEDERAL) return [];

  if (actor.role === ROLE.STATE) {
    if (!actor.state_name) return ["1=0"];
    params.push(actor.state_name.toLowerCase());
    return [`LOWER(COALESCE(${userAlias}.state_name, '')) = $${params.length}`];
  }

  if (actor.role === ROLE.SCHOOL) {
    if (!actor.school_id) return ["1=0"];
    params.push(actor.school_id);
    return [`${userAlias}.school_id = $${params.length}`];
  }

  if (actor.role === ROLE.PARENT) {
    params.push(actor.id);
    return [
      `EXISTS (
        SELECT 1
        FROM sf_parent_student_links l
        WHERE l.parent_user_id = $${params.length}
          AND l.student_user_id = ${userAlias}.id
          AND l.is_active = TRUE
      )`,
    ];
  }

  params.push(actor.id);
  return [`${userAlias}.id = $${params.length}`];
}

function canAccessStudent(actor, studentRow) {
  if (!actor || !studentRow) return false;

  if (actor.role === ROLE.FEDERAL) return true;

  if (actor.role === ROLE.STATE) {
    if (!actor.state_name || !studentRow.state_name) return false;
    return actor.state_name.toLowerCase() === studentRow.state_name.toLowerCase();
  }

  if (actor.role === ROLE.SCHOOL) {
    if (!actor.school_id || !studentRow.school_id) return false;
    return actor.school_id === studentRow.school_id;
  }

  return actor.id === studentRow.id;
}

function canAccessUser(actor, userRow) {
  if (!actor || !userRow) return false;

  if (actor.role === ROLE.FEDERAL) return true;
  if (actor.id === userRow.id) return true;

  if (actor.role === ROLE.STATE) {
    if (!actor.state_name) return false;
    const targetState =
      userRow.state_name || userRow.school_state_name || null;
    if (!targetState) return false;
    return actor.state_name.toLowerCase() === targetState.toLowerCase();
  }

  if (actor.role === ROLE.SCHOOL) {
    if (!actor.school_id || !userRow.school_id) return false;
    return actor.school_id === userRow.school_id;
  }

  if (actor.role === ROLE.STUDENT) {
    if (!actor.school_id || !userRow.school_id) return false;
    return actor.school_id === userRow.school_id;
  }

  return false;
}

function canAccessTask(actor, taskRow) {
  const studentLike = {
    id: taskRow.student_id,
    school_id: taskRow.student_school_id,
    state_name: taskRow.student_state_name,
  };
  return canAccessStudent(actor, studentLike);
}

function normalizeIdArray(value) {
  if (!Array.isArray(value)) return [];
  return Array.from(
    new Set(
      value
        .map((entry) => normalizeText(entry))
        .filter((entry) => entry.length > 0)
    )
  );
}

function toIcsUtc(dateLike) {
  const dt = new Date(dateLike);
  if (Number.isNaN(dt.getTime())) return "";
  return dt.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

function escapeIcsText(value) {
  return String(value || "")
    .replace(/\\/g, "\\\\")
    .replace(/\n/g, "\\n")
    .replace(/,/g, "\\,")
    .replace(/;/g, "\\;");
}

function buildMeetingCalendarIcs(meetingRow) {
  const startsAt = meetingRow.scheduled_for || meetingRow.created_at;
  const start = toIcsUtc(startsAt);
  if (!start) return "";

  const durationMinutes = Math.max(
    15,
    Math.min(480, Number(meetingRow.duration_minutes) || 45)
  );
  const endDate = new Date(startsAt);
  endDate.setMinutes(endDate.getMinutes() + durationMinutes);
  const end = toIcsUtc(endDate);
  const stamp = toIcsUtc(new Date());
  const joinUrl = `${JITSI_BASE_URL}/${encodeURIComponent(meetingRow.room_key)}`;

  const descriptionLines = [
    meetingRow.description || "",
    `Join URL: ${joinUrl}`,
  ].filter(Boolean);

  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//StudyFlow//Meetings//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    "BEGIN:VEVENT",
    `UID:${meetingRow.id}@studyflow`,
    `DTSTAMP:${stamp}`,
    `DTSTART:${start}`,
    `DTEND:${end}`,
    `SUMMARY:${escapeIcsText(meetingRow.title || "StudyFlow Meeting")}`,
    `DESCRIPTION:${escapeIcsText(descriptionLines.join("\n"))}`,
  ];

  for (const minutes of DEFAULT_REMINDER_OFFSETS) {
    lines.push("BEGIN:VALARM");
    lines.push(`TRIGGER:-PT${minutes}M`);
    lines.push("ACTION:DISPLAY");
    lines.push(
      `DESCRIPTION:${escapeIcsText(
        `${meetingRow.title || "Meeting"} starts in ${minutes} minute(s)`
      )}`
    );
    lines.push("END:VALARM");
  }

  lines.push("END:VEVENT");
  lines.push("END:VCALENDAR");

  return `${lines.join("\r\n")}\r\n`;
}

function mapMessage(row) {
  return {
    id: row.id,
    senderId: row.sender_user_id,
    senderName: row.sender_name || null,
    recipientId: row.recipient_user_id,
    recipientName: row.recipient_name || null,
    body: row.body,
    isBroadcast: Boolean(row.is_broadcast),
    meetingId: row.meeting_id || null,
    createdAt: row.created_at,
    readAt: row.read_at || null,
  };
}

function mapMeeting(row, participants = []) {
  return {
    id: row.id,
    title: row.title,
    description: row.description || "",
    roomKey: row.room_key,
    joinUrl: `${JITSI_BASE_URL}/${encodeURIComponent(row.room_key)}`,
    hostUserId: row.host_user_id,
    hostName: row.host_name || null,
    scheduledFor: row.scheduled_for || null,
    durationMinutes: Number(row.duration_minutes) || 45,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    participants,
    notes: {
      transcript: row.transcript || "",
      summary: row.summary_json || null,
      updatedAt: row.notes_updated_at || null,
      updatedByUserId: row.notes_updated_by_user_id || null,
    },
  };
}

function mapActionItem(row) {
  return {
    id: row.id,
    userId: row.user_id,
    meetingId: row.meeting_id || null,
    meetingTitle: row.meeting_title || null,
    clientKey: row.client_key || null,
    title: row.title,
    details: row.details || "",
    dueAt: row.due_at || null,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapNotification(row) {
  return {
    id: row.id,
    userId: row.user_id,
    actorUserId: row.actor_user_id || null,
    actorName: row.actor_name || null,
    type: row.type,
    title: row.title,
    body: row.body || "",
    entityType: row.entity_type || null,
    entityId: row.entity_id || null,
    isRead: Boolean(row.is_read),
    readAt: row.read_at || null,
    createdAt: row.created_at,
  };
}

function asyncRoute(handler) {
  return (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}

function requireRole(roles) {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ error: "Forbidden for this role" });
    }
    return next();
  };
}

function normalizeNotificationText(value, maxLength = 500) {
  return normalizeText(value).slice(0, maxLength);
}

function normalizeAuditText(value, maxLength = 200) {
  return normalizeText(value).slice(0, maxLength);
}

function requestIp(req) {
  const forwarded = normalizeText(req?.headers?.["x-forwarded-for"]);
  if (forwarded) return forwarded.split(",")[0].trim().slice(0, 120);
  return normalizeText(req?.ip || req?.socket?.remoteAddress || "").slice(0, 120);
}

async function createAuditEvent(payload = {}) {
  const eventType = normalizeAuditText(payload.eventType, 120) || "system.event";
  const status = normalizeAuditText(payload.status, 30) || "success";
  const actorUserId = normalizeOptionalText(payload.actorUserId);
  const actorRole = normalizeOptionalText(normalizeAuditText(payload.actorRole, 40));
  const entityType = normalizeOptionalText(normalizeAuditText(payload.entityType, 80));
  const entityId = normalizeOptionalText(normalizeAuditText(payload.entityId, 120));
  const summary = normalizeOptionalText(normalizeNotificationText(payload.summary || "", 700));
  const requestMethod = normalizeOptionalText(
    normalizeAuditText(payload.requestMethod, 20).toUpperCase()
  );
  const requestPath = normalizeOptionalText(normalizeAuditText(payload.requestPath, 240));
  const requestIpValue = normalizeOptionalText(normalizeAuditText(payload.requestIp, 120));
  const metadata =
    payload.metadata && typeof payload.metadata === "object" ? payload.metadata : null;

  await pool.query(
    `
      INSERT INTO sf_audit_events (
        id, actor_user_id, actor_role, event_type, status, entity_type, entity_id,
        summary, metadata, request_method, request_path, request_ip, created_at
      )
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
    `,
    [
      makeId(),
      actorUserId,
      actorRole,
      eventType,
      status,
      entityType,
      entityId,
      summary,
      metadata,
      requestMethod,
      requestPath,
      requestIpValue,
      nowIso(),
    ]
  );
}

function safeAudit(payload) {
  return createAuditEvent(payload).catch((error) => {
    console.error("Failed to write audit event:", error?.message || error);
  });
}

async function createNotifications(userIds, payload = {}) {
  const uniqueUserIds = Array.from(
    new Set(
      (Array.isArray(userIds) ? userIds : [])
        .map((entry) => normalizeText(entry))
        .filter(Boolean)
    )
  );
  if (!uniqueUserIds.length) return;

  const type = normalizeNotificationText(payload.type || "activity", 80) || "activity";
  const title =
    normalizeNotificationText(payload.title || "StudyFlow update", 240) ||
    "StudyFlow update";
  const body = normalizeOptionalText(normalizeNotificationText(payload.body || "", 1000));
  const entityType = normalizeOptionalText(
    normalizeNotificationText(payload.entityType || "", 80)
  );
  const entityId = normalizeOptionalText(normalizeNotificationText(payload.entityId || "", 80));
  const actorUserId = normalizeOptionalText(payload.actorUserId);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const userId of uniqueUserIds) {
      const id = makeId();
      await client.query(
        `
          INSERT INTO sf_notifications (
            id, user_id, actor_user_id, type, title, body, entity_type, entity_id,
            is_read, read_at, created_at
          )
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,FALSE,NULL,$9)
        `,
        [
          id,
          userId,
          actorUserId,
          type,
          title,
          body,
          entityType,
          entityId,
          nowIso(),
        ]
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

function safeNotify(userIds, payload) {
  return createNotifications(userIds, payload).catch((error) => {
    console.error("Failed to create notifications:", error?.message || error);
  });
}

async function findUserById(userId) {
  const query = `
    SELECT
      u.*,
      s.name AS school_name,
      s.state_name AS school_state_name,
      s.lga_name AS school_lga_name
    FROM sf_users u
    LEFT JOIN sf_schools s ON s.id = u.school_id
    WHERE u.id = $1
    LIMIT 1
  `;
  const result = await pool.query(query, [userId]);
  return result.rows[0] || null;
}

async function listAccessibleUsers(actor, filters = {}) {
  const params = [];
  const clauses = ["1=1"];
  const query = normalizeOptionalText(filters.query);
  const ids = normalizeIdArray(filters.ids);
  const includeSelf = filters.includeSelf !== false;

  if (query) {
    params.push(`%${query.toLowerCase()}%`);
    clauses.push(
      `(LOWER(u.name) LIKE $${params.length} OR LOWER(u.email) LIKE $${params.length})`
    );
  }

  if (ids.length) {
    params.push(ids);
    clauses.push(`u.id::text = ANY($${params.length}::text[])`);
  }

  const sql = `
    SELECT
      u.*,
      s.name AS school_name,
      s.state_name AS school_state_name,
      s.lga_name AS school_lga_name
    FROM sf_users u
    LEFT JOIN sf_schools s ON s.id = u.school_id
    WHERE ${clauses.join(" AND ")}
    ORDER BY u.name ASC
    LIMIT 2000
  `;

  const result = await pool.query(sql, params);
  return result.rows.filter((row) => {
    if (!includeSelf && row.id === actor.id) return false;
    return canAccessUser(actor, row);
  });
}

async function isMeetingParticipant(meetingId, userId) {
  const query = `
    SELECT 1
    FROM sf_meeting_participants
    WHERE meeting_id = $1 AND user_id = $2
    LIMIT 1
  `;
  const result = await pool.query(query, [meetingId, userId]);
  return Boolean(result.rows.length);
}

async function fetchMeetingById(meetingId) {
  const query = `
    SELECT
      m.*,
      host.name AS host_name,
      n.transcript,
      n.summary_json,
      n.updated_at AS notes_updated_at,
      n.updated_by_user_id AS notes_updated_by_user_id
    FROM sf_meetings m
    JOIN sf_users host ON host.id = m.host_user_id
    LEFT JOIN sf_meeting_notes n ON n.meeting_id = m.id
    WHERE m.id = $1
    LIMIT 1
  `;
  const result = await pool.query(query, [meetingId]);
  return result.rows[0] || null;
}

async function fetchMeetingParticipants(meetingIds) {
  const ids = normalizeIdArray(meetingIds);
  if (!ids.length) return [];

  const query = `
    SELECT
      p.meeting_id,
      p.role AS participant_role,
      p.joined_at,
      u.id,
      u.name,
      u.email,
      u.role,
      u.school_id,
      u.state_name,
      u.lga_name,
      u.grade_level,
      u.created_at,
      s.name AS school_name,
      s.state_name AS school_state_name,
      s.lga_name AS school_lga_name
    FROM sf_meeting_participants p
    JOIN sf_users u ON u.id = p.user_id
    LEFT JOIN sf_schools s ON s.id = u.school_id
    WHERE p.meeting_id::text = ANY($1::text[])
    ORDER BY p.created_at ASC
  `;
  const result = await pool.query(query, [ids]);
  return result.rows;
}

async function listMeetingsForUser(userId) {
  const query = `
    SELECT
      m.*,
      host.name AS host_name,
      n.transcript,
      n.summary_json,
      n.updated_at AS notes_updated_at,
      n.updated_by_user_id AS notes_updated_by_user_id
    FROM sf_meetings m
    JOIN sf_meeting_participants p
      ON p.meeting_id = m.id
      AND p.user_id = $1
    JOIN sf_users host ON host.id = m.host_user_id
    LEFT JOIN sf_meeting_notes n ON n.meeting_id = m.id
    ORDER BY COALESCE(m.scheduled_for, m.created_at) DESC
    LIMIT 500
  `;
  const result = await pool.query(query, [userId]);
  return result.rows;
}

async function fetchActionItemsByUser(userId, filters = {}) {
  const params = [userId];
  const clauses = ["a.user_id = $1"];

  const meetingId = normalizeOptionalText(filters.meetingId);
  const status = normalizeOptionalText(filters.status);

  if (meetingId) {
    params.push(meetingId);
    clauses.push(`a.meeting_id = $${params.length}`);
  }
  if (status === "Todo" || status === "Done") {
    params.push(status);
    clauses.push(`a.status = $${params.length}`);
  }

  const query = `
    SELECT
      a.*,
      m.title AS meeting_title
    FROM sf_action_items a
    LEFT JOIN sf_meetings m ON m.id = a.meeting_id
    WHERE ${clauses.join(" AND ")}
    ORDER BY
      CASE a.status WHEN 'Todo' THEN 0 ELSE 1 END,
      a.due_at NULLS LAST,
      a.updated_at DESC
    LIMIT 1000
  `;
  const result = await pool.query(query, params);
  return result.rows;
}

async function fetchActionItemById(itemId) {
  const query = `
    SELECT
      a.*,
      m.title AS meeting_title
    FROM sf_action_items a
    LEFT JOIN sf_meetings m ON m.id = a.meeting_id
    WHERE a.id = $1
    LIMIT 1
  `;
  const result = await pool.query(query, [itemId]);
  return result.rows[0] || null;
}

async function listScopedStudents(actor, filters = {}) {
  const params = [];
  const clauses = ["u.role = 'student'"];
  clauses.push(...buildStudentScopeClauses(actor, params, "u"));

  const studentId = normalizeOptionalText(filters.studentId);
  const schoolId = normalizeOptionalText(filters.schoolId);
  const lga = normalizeOptionalText(filters.lga);
  const state = normalizeOptionalText(filters.state);

  if (studentId) {
    params.push(studentId);
    clauses.push(`u.id = $${params.length}`);
  }
  if (schoolId) {
    params.push(schoolId);
    clauses.push(`u.school_id = $${params.length}`);
  }
  if (lga) {
    params.push(lga.toLowerCase());
    clauses.push(`LOWER(COALESCE(u.lga_name, '')) = $${params.length}`);
  }
  if (state) {
    params.push(state.toLowerCase());
    clauses.push(`LOWER(COALESCE(u.state_name, '')) = $${params.length}`);
  }

  const query = `
    SELECT
      u.id,
      u.name,
      u.email,
      u.role,
      u.school_id,
      u.state_name,
      u.lga_name,
      u.grade_level,
      u.created_at,
      s.name AS school_name
    FROM sf_users u
    LEFT JOIN sf_schools s ON s.id = u.school_id
    WHERE ${clauses.join(" AND ")}
    ORDER BY u.name ASC
  `;
  const result = await pool.query(query, params);
  return result.rows;
}

async function listScopedSchools(actor, filters = {}) {
  const params = [];
  const clauses = ["1=1"];

  if (actor.role === ROLE.STUDENT) {
    if (!actor.school_id) return [];
    params.push(actor.school_id);
    clauses.push(`s.id = $${params.length}`);
  } else if (actor.role === ROLE.SCHOOL) {
    if (!actor.school_id) return [];
    params.push(actor.school_id);
    clauses.push(`s.id = $${params.length}`);
  } else if (actor.role === ROLE.STATE) {
    if (!actor.state_name) return [];
    params.push(actor.state_name.toLowerCase());
    clauses.push(`LOWER(s.state_name) = $${params.length}`);
  }

  const stateFilter = normalizeOptionalText(filters.state);
  const lgaFilter = normalizeOptionalText(filters.lga);

  if (stateFilter) {
    params.push(stateFilter.toLowerCase());
    clauses.push(`LOWER(s.state_name) = $${params.length}`);
  }
  if (lgaFilter) {
    params.push(lgaFilter.toLowerCase());
    clauses.push(`LOWER(s.lga_name) = $${params.length}`);
  }

  const query = `
    SELECT
      s.id,
      s.name,
      s.state_name,
      s.lga_name,
      s.owner_user_id,
      s.created_at,
      COUNT(DISTINCT u.id)::int AS student_count,
      COUNT(t.id)::int AS task_count
    FROM sf_schools s
    LEFT JOIN sf_users u
      ON u.school_id = s.id
      AND u.role = 'student'
    LEFT JOIN sf_tasks t ON t.student_id = u.id
    WHERE ${clauses.join(" AND ")}
    GROUP BY s.id
    ORDER BY s.state_name, s.lga_name, s.name
  `;
  const result = await pool.query(query, params);
  return result.rows;
}

async function filterAccessibleStudentIds(actor, requestedIds) {
  const deduped = Array.from(
    new Set(
      requestedIds.map((id) => normalizeText(id)).filter((id) => id.length > 0)
    )
  );
  if (!deduped.length) return [];

  const params = [deduped];
  const clauses = ["u.role = 'student'", "u.id::text = ANY($1::text[])"];
  clauses.push(...buildStudentScopeClauses(actor, params, "u"));

  const query = `SELECT u.id FROM sf_users u WHERE ${clauses.join(" AND ")}`;
  const result = await pool.query(query, params);
  return result.rows.map((row) => row.id);
}

async function fetchTasksByStudentIds(studentIds, filters = {}) {
  if (!studentIds.length) return [];

  const params = [studentIds];
  const clauses = ["t.student_id::text = ANY($1::text[])"];
  const status = normalizeOptionalText(filters.status);

  if (status && status !== "All" && VALID_STATUSES.has(status)) {
    const normalizedFilter = canonicalStatus(status);
    if (normalizedFilter === STATUS.GRADED) {
      clauses.push("t.status IN ('Graded', 'Done')");
    } else {
      params.push(normalizedFilter);
      clauses.push(`t.status = $${params.length}`);
    }
  }

  const query = `
    SELECT
      t.*,
      u.name AS student_name,
      u.school_id AS student_school_id,
      u.state_name AS student_state_name,
      u.lga_name AS student_lga_name,
      s.name AS school_name
    FROM sf_tasks t
    JOIN sf_users u ON u.id = t.student_id
    LEFT JOIN sf_schools s ON s.id = u.school_id
    WHERE ${clauses.join(" AND ")}
    ORDER BY t.updated_at DESC
  `;
  const result = await pool.query(query, params);
  return result.rows;
}

async function fetchTaskById(taskId) {
  const query = `
    SELECT
      t.*,
      u.name AS student_name,
      u.school_id AS student_school_id,
      u.state_name AS student_state_name,
      u.lga_name AS student_lga_name,
      s.name AS school_name
    FROM sf_tasks t
    JOIN sf_users u ON u.id = t.student_id
    LEFT JOIN sf_schools s ON s.id = u.school_id
    WHERE t.id = $1
    LIMIT 1
  `;
  const result = await pool.query(query, [taskId]);
  return result.rows[0] || null;
}

async function listScopedCourses(actor, filters = {}) {
  const params = [];
  const clauses = ["c.is_archived = FALSE"];
  clauses.push(...buildCourseScopeClauses(actor, params, "c"));
  if (filters.onlyPublished) clauses.push("c.is_published = TRUE");

  const search = normalizeOptionalText(filters.search);
  if (search) {
    params.push(`%${search.toLowerCase()}%`);
    clauses.push(
      `(LOWER(c.title) LIKE $${params.length} OR LOWER(COALESCE(c.description, '')) LIKE $${params.length})`
    );
  }

  const query = `
    SELECT
      c.*,
      creator.name AS created_by_name,
      s.name AS school_name,
      COUNT(DISTINCT m.id)::int AS module_count,
      COUNT(DISTINCT a.id)::int AS assessment_count,
      COUNT(DISTINCT e.student_id)::int AS enrolled_count,
      EXISTS (
        SELECT 1
        FROM sf_course_enrollments ce
        WHERE ce.course_id = c.id
      ) AS has_enrollments
    FROM sf_courses c
    JOIN sf_users creator ON creator.id = c.created_by_user_id
    LEFT JOIN sf_schools s ON s.id = c.school_id
    LEFT JOIN sf_course_modules m ON m.course_id = c.id
    LEFT JOIN sf_course_assessments a ON a.course_id = c.id
    LEFT JOIN sf_course_enrollments e ON e.course_id = c.id
    WHERE ${clauses.join(" AND ")}
    GROUP BY c.id, creator.name, s.name
    ORDER BY c.updated_at DESC, c.created_at DESC
    LIMIT 1000
  `;
  const result = await pool.query(query, params);
  return result.rows;
}

async function listScopedCourseBundles(actor, filters = {}) {
  const params = [];
  const clauses = ["1=1"];
  clauses.push(...buildOwnerScopeClauses(actor, params, "b"));
  if (filters.onlyPublished) clauses.push("b.is_published = TRUE");

  const result = await pool.query(
    `
      SELECT
        b.*,
        s.name AS school_name,
        COUNT(i.course_id)::int AS courses_count
      FROM sf_course_bundles b
      LEFT JOIN sf_schools s ON s.id = b.school_id
      LEFT JOIN sf_course_bundle_items i ON i.bundle_id = b.id
      WHERE ${clauses.join(" AND ")}
      GROUP BY b.id, s.name
      ORDER BY b.updated_at DESC, b.created_at DESC
      LIMIT 500
    `,
    params
  );
  return result.rows;
}

async function fetchCourseBundleById(bundleId) {
  const result = await pool.query(
    `
      SELECT
        b.*,
        s.name AS school_name,
        COUNT(i.course_id)::int AS courses_count
      FROM sf_course_bundles b
      LEFT JOIN sf_schools s ON s.id = b.school_id
      LEFT JOIN sf_course_bundle_items i ON i.bundle_id = b.id
      WHERE b.id = $1
      GROUP BY b.id, s.name
      LIMIT 1
    `,
    [bundleId]
  );
  return result.rows[0] || null;
}

async function fetchBundleCourses(bundleId) {
  const result = await pool.query(
    `
      SELECT
        c.*,
        creator.name AS created_by_name,
        s.name AS school_name,
        0::int AS module_count,
        0::int AS assessment_count,
        0::int AS enrolled_count,
        FALSE AS has_enrollments
      FROM sf_course_bundle_items i
      JOIN sf_courses c ON c.id = i.course_id
      JOIN sf_users creator ON creator.id = c.created_by_user_id
      LEFT JOIN sf_schools s ON s.id = c.school_id
      WHERE i.bundle_id = $1
        AND c.is_archived = FALSE
      ORDER BY c.title ASC
    `,
    [bundleId]
  );
  return result.rows;
}

async function fetchCourseById(courseId) {
  const query = `
    SELECT
      c.*,
      creator.name AS created_by_name,
      s.name AS school_name,
      COUNT(DISTINCT m.id)::int AS module_count,
      COUNT(DISTINCT a.id)::int AS assessment_count,
      COUNT(DISTINCT e.student_id)::int AS enrolled_count,
      EXISTS (
        SELECT 1
        FROM sf_course_enrollments ce
        WHERE ce.course_id = c.id
      ) AS has_enrollments
    FROM sf_courses c
    JOIN sf_users creator ON creator.id = c.created_by_user_id
    LEFT JOIN sf_schools s ON s.id = c.school_id
    LEFT JOIN sf_course_modules m ON m.course_id = c.id
    LEFT JOIN sf_course_assessments a ON a.course_id = c.id
    LEFT JOIN sf_course_enrollments e ON e.course_id = c.id
    WHERE c.id = $1
      AND c.is_archived = FALSE
    GROUP BY c.id, creator.name, s.name
    LIMIT 1
  `;
  const result = await pool.query(query, [courseId]);
  return result.rows[0] || null;
}

async function fetchCourseModules(courseId) {
  const result = await pool.query(
    `
      SELECT *
      FROM sf_course_modules
      WHERE course_id = $1
      ORDER BY module_order ASC, created_at ASC
    `,
    [courseId]
  );
  return result.rows;
}

async function fetchCourseAssessments(courseId, options = {}) {
  const includeDraft = options.includeDraft === true;
  const params = [courseId];
  const clauses = ["a.course_id = $1"];
  if (!includeDraft) clauses.push("a.is_published = TRUE");

  const result = await pool.query(
    `
      SELECT
        a.*,
        COUNT(q.id)::int AS question_count
      FROM sf_course_assessments a
      LEFT JOIN sf_course_questions q ON q.assessment_id = a.id
      WHERE ${clauses.join(" AND ")}
      GROUP BY a.id
      ORDER BY a.due_at NULLS LAST, a.created_at ASC
    `,
    params
  );
  return result.rows;
}

async function fetchAssessmentById(assessmentId) {
  const result = await pool.query(
    `
      SELECT
        a.*,
        c.owner_role,
        c.school_id,
        c.state_name,
        c.is_archived,
        COUNT(q.id)::int AS question_count
      FROM sf_course_assessments a
      JOIN sf_courses c ON c.id = a.course_id
      LEFT JOIN sf_course_questions q ON q.assessment_id = a.id
      WHERE a.id = $1
      GROUP BY a.id, c.owner_role, c.school_id, c.state_name, c.is_archived
      LIMIT 1
    `,
    [assessmentId]
  );
  return result.rows[0] || null;
}

async function fetchAssessmentQuestions(assessmentId) {
  const result = await pool.query(
    `
      SELECT *
      FROM sf_course_questions
      WHERE assessment_id = $1
      ORDER BY question_order ASC, created_at ASC
    `,
    [assessmentId]
  );
  return result.rows;
}

async function fetchAssessmentAttempts(assessmentId, options = {}) {
  const params = [assessmentId];
  const clauses = ["a.assessment_id = $1"];

  if (options.studentId) {
    params.push(options.studentId);
    clauses.push(`a.student_id = $${params.length}`);
  }

  const result = await pool.query(
    `
      SELECT
        a.*,
        u.name AS student_name,
        ass.title AS assessment_title
      FROM sf_course_attempts a
      JOIN sf_users u ON u.id = a.student_id
      JOIN sf_course_assessments ass ON ass.id = a.assessment_id
      WHERE ${clauses.join(" AND ")}
      ORDER BY a.created_at DESC
      LIMIT 300
    `,
    params
  );
  return result.rows;
}

async function countStudentAssessmentAttempts(assessmentId, studentId) {
  const result = await pool.query(
    `
      SELECT COUNT(*)::int AS total
      FROM sf_course_attempts
      WHERE assessment_id = $1
        AND student_id = $2
    `,
    [assessmentId, studentId]
  );
  return Number(result.rows[0]?.total || 0);
}

async function fetchStudentCourseEnrollment(courseId, studentId) {
  const result = await pool.query(
    `
      SELECT *
      FROM sf_course_enrollments
      WHERE course_id = $1
        AND student_id = $2
      LIMIT 1
    `,
    [courseId, studentId]
  );
  return result.rows[0] || null;
}

function isCourseEnrollmentActive(enrollment) {
  if (!enrollment) return false;
  const status = normalizeCourseEnrollmentStatus(enrollment.payment_status, "active");
  return status === "active";
}

async function fetchCourseEnrollments(courseId) {
  const result = await pool.query(
    `
      SELECT
        e.course_id,
        e.student_id,
        e.assigned_by_user_id,
        e.enrollment_type,
        e.payment_status,
        e.payment_mode,
        e.payment_reference,
        e.payment_evidence_url,
        e.paid_amount_kobo,
        e.confirmed_by_user_id,
        e.confirmed_at,
        e.created_at,
        e.updated_at,
        u.name AS student_name,
        u.school_id,
        u.state_name
      FROM sf_course_enrollments e
      JOIN sf_users u ON u.id = e.student_id
      WHERE e.course_id = $1
      ORDER BY e.created_at DESC
    `,
    [courseId]
  );
  return result.rows.map((row) => ({
    courseId: row.course_id,
    studentId: row.student_id,
    studentName: row.student_name || null,
    schoolId: row.school_id || null,
    stateName: row.state_name || null,
    assignedByUserId: row.assigned_by_user_id || null,
    enrollmentType: row.enrollment_type || "assigned",
    paymentStatus: row.payment_status || "active",
    paymentMode: row.payment_mode || null,
    paymentReference: row.payment_reference || null,
    paymentEvidenceUrl: row.payment_evidence_url || null,
    paidAmountKobo: Number(row.paid_amount_kobo || 0),
    paidAmountNaira: Number(row.paid_amount_kobo || 0) / 100,
    confirmedByUserId: row.confirmed_by_user_id || null,
    confirmedAt: row.confirmed_at || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at || row.created_at,
  }));
}

async function buildStudentCgpaSummary(studentUserId, options = {}) {
  const gradingScale = options.gradingScale === "us_4" ? "us_4" : "ng_5";
  const enrollmentsResult = await pool.query(
    `
      SELECT
        e.*,
        c.title AS course_title,
        c.category AS course_category,
        c.credit_units,
        c.pricing_type,
        c.price_kobo
      FROM sf_course_enrollments e
      JOIN sf_courses c ON c.id = e.course_id
      WHERE e.student_id = $1
        AND c.is_archived = FALSE
        AND c.is_published = TRUE
      ORDER BY e.updated_at DESC, e.created_at DESC
    `,
    [studentUserId]
  );
  const enrollmentRows = enrollmentsResult.rows;
  const courseIds = enrollmentRows.map((row) => row.course_id);
  if (!courseIds.length) {
    return {
      gradingScale,
      cgpa: 0,
      totalCreditUnits: 0,
      selectedCoursesCount: 0,
      activeCoursesCount: 0,
      overallCourseProgress: 0,
      pendingPaymentCourses: 0,
      courses: [],
      upcomingDeadlines: [],
    };
  }

  const [assessmentsResult, attemptsResult] = await Promise.all([
    pool.query(
      `
        SELECT *
        FROM sf_course_assessments
        WHERE course_id = ANY($1::uuid[])
          AND is_published = TRUE
      `,
      [courseIds]
    ),
    pool.query(
      `
        SELECT *
        FROM sf_course_attempts
        WHERE student_id = $1
          AND course_id = ANY($2::uuid[])
      `,
      [studentUserId, courseIds]
    ),
  ]);

  const assessmentsByCourse = new Map();
  for (const assessment of assessmentsResult.rows) {
    if (!assessmentsByCourse.has(assessment.course_id)) {
      assessmentsByCourse.set(assessment.course_id, []);
    }
    assessmentsByCourse.get(assessment.course_id).push(assessment);
  }

  const bestAttemptByAssessment = new Map();
  for (const attempt of attemptsResult.rows) {
    const existing = bestAttemptByAssessment.get(attempt.assessment_id);
    if (!existing) {
      bestAttemptByAssessment.set(attempt.assessment_id, attempt);
      continue;
    }
    const existingPercent = Number(existing.percent || 0);
    const nextPercent = Number(attempt.percent || 0);
    if (nextPercent > existingPercent) {
      bestAttemptByAssessment.set(attempt.assessment_id, attempt);
      continue;
    }
    if (nextPercent === existingPercent) {
      const existingTs = new Date(existing.created_at || 0).getTime();
      const nextTs = new Date(attempt.created_at || 0).getTime();
      if (nextTs > existingTs) bestAttemptByAssessment.set(attempt.assessment_id, attempt);
    }
  }

  let totalQualityPoints = 0;
  let totalCreditUnits = 0;
  let progressSum = 0;
  let activeCoursesCount = 0;
  let pendingPaymentCourses = 0;
  const nowMs = Date.now();
  const upcomingDeadlines = [];
  const courses = enrollmentRows.map((row) => {
    const paymentStatus = normalizeCourseEnrollmentStatus(row.payment_status, "active");
    const isActive = paymentStatus === "active";
    if (isActive) activeCoursesCount += 1;
    else pendingPaymentCourses += 1;

    const creditUnits = Math.max(1, Number(row.credit_units || 3));
    const assessments = assessmentsByCourse.get(row.course_id) || [];
    const weightedComponents = assessments.map((assessment) => ({
      id: assessment.id,
      title: assessment.title,
      assessmentType: assessment.assessment_type,
      dueAt: assessment.due_at || null,
      weightPercent: Number(assessment.weight_percent || 0),
      attempt: bestAttemptByAssessment.get(assessment.id) || null,
    }));

    let totalWeight = weightedComponents.reduce(
      (sum, component) => sum + Math.max(0, component.weightPercent),
      0
    );
    if (totalWeight <= 0 && weightedComponents.length) {
      totalWeight = weightedComponents.length * (100 / weightedComponents.length);
      for (const component of weightedComponents) component.weightPercent = 100 / weightedComponents.length;
    }

    let weightedScoreSum = 0;
    let weightedProgressSum = 0;
    for (const component of weightedComponents) {
      const normalizedWeight = totalWeight > 0 ? component.weightPercent / totalWeight : 0;
      const attemptPercent = Number(component.attempt?.percent || 0);
      weightedScoreSum += normalizedWeight * attemptPercent;
      weightedProgressSum += normalizedWeight * (component.attempt ? 100 : 0);

      if (isActive && component.dueAt) {
        const dueTs = new Date(component.dueAt).getTime();
        if (Number.isFinite(dueTs) && dueTs >= nowMs) {
          upcomingDeadlines.push({
            id: `${row.course_id}:${component.id}`,
            courseId: row.course_id,
            courseTitle: row.course_title,
            assessmentId: component.id,
            assessmentTitle: component.title,
            assessmentType: component.assessmentType,
            dueAt: component.dueAt,
            weightPercent: Math.round(component.weightPercent),
          });
        }
      }
    }

    const courseScore = Math.round(weightedScoreSum);
    const progress = Math.round(weightedProgressSum);
    progressSum += progress;

    const gradePoint = isActive ? gradePointFromPercent(courseScore, gradingScale) : 0;
    const qualityPoints = isActive ? gradePoint * creditUnits : 0;
    if (isActive) {
      totalQualityPoints += qualityPoints;
      totalCreditUnits += creditUnits;
    }

    return {
      courseId: row.course_id,
      title: row.course_title,
      category: row.course_category || "General",
      creditUnits,
      pricingType: row.pricing_type || "free",
      priceNaira: Number(row.price_kobo || 0) / 100,
      paymentStatus,
      isActive,
      selectedAt: row.created_at,
      updatedAt: row.updated_at || row.created_at,
      courseScore,
      progress,
      gradePoint,
      qualityPoints: Number(qualityPoints.toFixed(2)),
      components: weightedComponents.map((component) => ({
        id: component.id,
        title: component.title,
        assessmentType: component.assessmentType,
        dueAt: component.dueAt,
        weightPercent: Math.round(component.weightPercent),
        attemptPercent: Number(component.attempt?.percent || 0),
        attemptedAt: component.attempt?.created_at || null,
      })),
    };
  });

  const cgpa = totalCreditUnits
    ? Number((totalQualityPoints / totalCreditUnits).toFixed(2))
    : 0;
  const overallCourseProgress = courses.length
    ? Math.round(progressSum / courses.length)
    : 0;

  upcomingDeadlines.sort(
    (a, b) => new Date(a.dueAt).getTime() - new Date(b.dueAt).getTime()
  );

  return {
    gradingScale,
    cgpa,
    totalCreditUnits,
    selectedCoursesCount: courses.length,
    activeCoursesCount,
    pendingPaymentCourses,
    overallCourseProgress,
    courses,
    upcomingDeadlines: upcomingDeadlines.slice(0, 80),
  };
}

async function bootstrapSchema() {
  const schemaSql = `
    CREATE TABLE IF NOT EXISTS sf_schools (
      id UUID PRIMARY KEY,
      name TEXT NOT NULL,
      state_name TEXT NOT NULL,
      lga_name TEXT NOT NULL,
      owner_user_id UUID,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
      suspended_reason TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_sf_schools_unique_name_scope
      ON sf_schools ((LOWER(name)), (LOWER(state_name)), (LOWER(lga_name)));

    CREATE TABLE IF NOT EXISTS sf_users (
      id UUID PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('student', 'parent', 'school', 'state', 'federal')),
      school_id UUID REFERENCES sf_schools(id) ON DELETE SET NULL,
      state_name TEXT,
      lga_name TEXT,
      grade_level TEXT,
      bio TEXT,
      avatar_url TEXT,
      phone TEXT,
      date_of_birth DATE,
      gender TEXT,
      address_line TEXT,
      guardian_name TEXT,
      bank_name TEXT,
      bank_account_name TEXT,
      bank_account_number TEXT,
      is_identity_verified BOOLEAN NOT NULL DEFAULT FALSE,
      verified_by_user_id UUID REFERENCES sf_users(id) ON DELETE SET NULL,
      verified_at TIMESTAMPTZ,
      parent_link_code TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_sf_users_role ON sf_users(role);
    CREATE INDEX IF NOT EXISTS idx_sf_users_school_id ON sf_users(school_id);
    CREATE INDEX IF NOT EXISTS idx_sf_users_state_name ON sf_users(state_name);

    CREATE TABLE IF NOT EXISTS sf_parent_student_links (
      id UUID PRIMARY KEY,
      parent_user_id UUID NOT NULL REFERENCES sf_users(id) ON DELETE CASCADE,
      student_user_id UUID NOT NULL REFERENCES sf_users(id) ON DELETE CASCADE,
      relationship_label TEXT,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (parent_user_id, student_user_id)
    );

    CREATE INDEX IF NOT EXISTS idx_sf_parent_links_parent
      ON sf_parent_student_links(parent_user_id, is_active);
    CREATE INDEX IF NOT EXISTS idx_sf_parent_links_student
      ON sf_parent_student_links(student_user_id, is_active);

    CREATE TABLE IF NOT EXISTS sf_parent_reviews (
      id UUID PRIMARY KEY,
      parent_user_id UUID NOT NULL REFERENCES sf_users(id) ON DELETE CASCADE,
      student_user_id UUID NOT NULL REFERENCES sf_users(id) ON DELETE CASCADE,
      rating INTEGER NOT NULL DEFAULT 5 CHECK (rating >= 1 AND rating <= 5),
      review_text TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (parent_user_id, student_user_id)
    );

    CREATE INDEX IF NOT EXISTS idx_sf_parent_reviews_student
      ON sf_parent_reviews(student_user_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS sf_tasks (
      id UUID PRIMARY KEY,
      student_id UUID NOT NULL REFERENCES sf_users(id) ON DELETE CASCADE,
      created_by_user_id UUID NOT NULL REFERENCES sf_users(id) ON DELETE RESTRICT,
      title TEXT NOT NULL,
      description TEXT,
      category TEXT NOT NULL DEFAULT 'Assignment',
      priority TEXT NOT NULL DEFAULT 'Medium',
      status TEXT NOT NULL CHECK (status IN ('Todo', 'In Progress', 'Submitted', 'Graded', 'Done')),
      deadline TIMESTAMPTZ,
      progress INTEGER NOT NULL DEFAULT 0 CHECK (progress >= 0 AND progress <= 100),
      learning_summary TEXT,
      grade TEXT,
      grade_feedback TEXT,
      graded_at TIMESTAMPTZ,
      graded_by_user_id UUID REFERENCES sf_users(id) ON DELETE SET NULL,
      reminder_offsets INTEGER[] NOT NULL DEFAULT ARRAY[30,10,5],
      source TEXT NOT NULL DEFAULT 'self' CHECK (source IN ('self', 'assigned')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_sf_tasks_student_id ON sf_tasks(student_id);
    CREATE INDEX IF NOT EXISTS idx_sf_tasks_status ON sf_tasks(status);
    CREATE INDEX IF NOT EXISTS idx_sf_tasks_deadline ON sf_tasks(deadline);

    CREATE TABLE IF NOT EXISTS sf_course_bundles (
      id UUID PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT,
      owner_role TEXT NOT NULL CHECK (owner_role IN ('school', 'state', 'federal')),
      created_by_user_id UUID NOT NULL REFERENCES sf_users(id) ON DELETE RESTRICT,
      school_id UUID REFERENCES sf_schools(id) ON DELETE SET NULL,
      state_name TEXT,
      discount_percent INTEGER NOT NULL DEFAULT 10 CHECK (discount_percent >= 0 AND discount_percent <= 90),
      price_kobo BIGINT NOT NULL DEFAULT 0 CHECK (price_kobo >= 0),
      is_published BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_sf_course_bundles_owner_role ON sf_course_bundles(owner_role);
    CREATE INDEX IF NOT EXISTS idx_sf_course_bundles_school ON sf_course_bundles(school_id);
    CREATE INDEX IF NOT EXISTS idx_sf_course_bundles_state ON sf_course_bundles(state_name);

    CREATE TABLE IF NOT EXISTS sf_course_bundle_items (
      bundle_id UUID NOT NULL REFERENCES sf_course_bundles(id) ON DELETE CASCADE,
      course_id UUID NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (bundle_id, course_id)
    );

    CREATE INDEX IF NOT EXISTS idx_sf_course_bundle_items_course
      ON sf_course_bundle_items(course_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS sf_courses (
      id UUID PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT,
      category TEXT NOT NULL DEFAULT 'General',
      level TEXT,
      credit_units INTEGER NOT NULL DEFAULT 3 CHECK (credit_units >= 1 AND credit_units <= 10),
      pricing_type TEXT NOT NULL DEFAULT 'free' CHECK (pricing_type IN ('free', 'paid', 'bundle')),
      price_kobo BIGINT NOT NULL DEFAULT 0 CHECK (price_kobo >= 0),
      owner_role TEXT NOT NULL CHECK (owner_role IN ('school', 'state', 'federal')),
      created_by_user_id UUID NOT NULL REFERENCES sf_users(id) ON DELETE RESTRICT,
      school_id UUID REFERENCES sf_schools(id) ON DELETE SET NULL,
      state_name TEXT,
      is_published BOOLEAN NOT NULL DEFAULT TRUE,
      is_archived BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_sf_courses_owner_role ON sf_courses(owner_role);
    CREATE INDEX IF NOT EXISTS idx_sf_courses_school ON sf_courses(school_id);
    CREATE INDEX IF NOT EXISTS idx_sf_courses_state ON sf_courses(state_name);
    CREATE TABLE IF NOT EXISTS sf_course_enrollments (
      id UUID PRIMARY KEY,
      course_id UUID NOT NULL REFERENCES sf_courses(id) ON DELETE CASCADE,
      student_id UUID NOT NULL REFERENCES sf_users(id) ON DELETE CASCADE,
      assigned_by_user_id UUID REFERENCES sf_users(id) ON DELETE SET NULL,
      enrollment_type TEXT NOT NULL DEFAULT 'assigned' CHECK (enrollment_type IN ('assigned', 'self_selected', 'bundle_selected')),
      payment_status TEXT NOT NULL DEFAULT 'active' CHECK (payment_status IN ('active', 'pending_payment', 'pending_confirmation', 'rejected')),
      payment_mode TEXT,
      payment_reference TEXT,
      payment_evidence_url TEXT,
      paid_amount_kobo BIGINT NOT NULL DEFAULT 0 CHECK (paid_amount_kobo >= 0),
      confirmed_by_user_id UUID REFERENCES sf_users(id) ON DELETE SET NULL,
      confirmed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (course_id, student_id)
    );

    CREATE INDEX IF NOT EXISTS idx_sf_course_enrollments_course
      ON sf_course_enrollments(course_id, student_id);
    CREATE INDEX IF NOT EXISTS idx_sf_course_enrollments_student
      ON sf_course_enrollments(student_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS sf_course_modules (
      id UUID PRIMARY KEY,
      course_id UUID NOT NULL REFERENCES sf_courses(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      content TEXT,
      module_order INTEGER NOT NULL DEFAULT 1,
      created_by_user_id UUID REFERENCES sf_users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_sf_course_modules_course
      ON sf_course_modules(course_id, module_order, created_at);

    CREATE TABLE IF NOT EXISTS sf_course_assessments (
      id UUID PRIMARY KEY,
      course_id UUID NOT NULL REFERENCES sf_courses(id) ON DELETE CASCADE,
      module_id UUID REFERENCES sf_course_modules(id) ON DELETE SET NULL,
      title TEXT NOT NULL,
      instructions TEXT,
      assessment_type TEXT NOT NULL CHECK (assessment_type IN ('assignment', 'test', 'project', 'exam', 'practice')),
      weight_percent INTEGER NOT NULL DEFAULT 25 CHECK (weight_percent >= 0 AND weight_percent <= 100),
      due_at TIMESTAMPTZ,
      duration_minutes INTEGER NOT NULL DEFAULT 30 CHECK (duration_minutes >= 5 AND duration_minutes <= 360),
      pass_mark INTEGER NOT NULL DEFAULT 50 CHECK (pass_mark >= 0 AND pass_mark <= 100),
      attempts_allowed INTEGER NOT NULL DEFAULT 1 CHECK (attempts_allowed >= 1 AND attempts_allowed <= 20),
      is_published BOOLEAN NOT NULL DEFAULT TRUE,
      created_by_user_id UUID REFERENCES sf_users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_sf_course_assessments_course
      ON sf_course_assessments(course_id, created_at);

    CREATE TABLE IF NOT EXISTS sf_course_questions (
      id UUID PRIMARY KEY,
      assessment_id UUID NOT NULL REFERENCES sf_course_assessments(id) ON DELETE CASCADE,
      question_order INTEGER NOT NULL DEFAULT 1,
      prompt TEXT NOT NULL,
      question_type TEXT NOT NULL CHECK (question_type IN ('mcq_single', 'short_text')),
      options_json JSONB,
      correct_answer_text TEXT NOT NULL,
      points INTEGER NOT NULL DEFAULT 1 CHECK (points >= 1 AND points <= 100),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_sf_course_questions_assessment
      ON sf_course_questions(assessment_id, question_order, created_at);

    CREATE TABLE IF NOT EXISTS sf_course_attempts (
      id UUID PRIMARY KEY,
      course_id UUID NOT NULL REFERENCES sf_courses(id) ON DELETE CASCADE,
      assessment_id UUID NOT NULL REFERENCES sf_course_assessments(id) ON DELETE CASCADE,
      student_id UUID NOT NULL REFERENCES sf_users(id) ON DELETE CASCADE,
      answers_json JSONB NOT NULL,
      score INTEGER NOT NULL DEFAULT 0,
      max_score INTEGER NOT NULL DEFAULT 0,
      percent INTEGER NOT NULL DEFAULT 0,
      passed BOOLEAN NOT NULL DEFAULT FALSE,
      feedback TEXT,
      submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_sf_course_attempts_assessment_student
      ON sf_course_attempts(assessment_id, student_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_sf_course_attempts_student
      ON sf_course_attempts(student_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS sf_messages (
      id UUID PRIMARY KEY,
      sender_user_id UUID NOT NULL REFERENCES sf_users(id) ON DELETE CASCADE,
      recipient_user_id UUID NOT NULL REFERENCES sf_users(id) ON DELETE CASCADE,
      body TEXT NOT NULL,
      is_broadcast BOOLEAN NOT NULL DEFAULT FALSE,
      meeting_id UUID,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      read_at TIMESTAMPTZ
    );

    CREATE INDEX IF NOT EXISTS idx_sf_messages_sender ON sf_messages(sender_user_id);
    CREATE INDEX IF NOT EXISTS idx_sf_messages_recipient ON sf_messages(recipient_user_id);
    CREATE INDEX IF NOT EXISTS idx_sf_messages_created_at ON sf_messages(created_at DESC);

    CREATE TABLE IF NOT EXISTS sf_meetings (
      id UUID PRIMARY KEY,
      room_key TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      description TEXT,
      host_user_id UUID NOT NULL REFERENCES sf_users(id) ON DELETE RESTRICT,
      scheduled_for TIMESTAMPTZ,
      duration_minutes INTEGER NOT NULL DEFAULT 45 CHECK (duration_minutes >= 15 AND duration_minutes <= 480),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS sf_meeting_participants (
      meeting_id UUID NOT NULL REFERENCES sf_meetings(id) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES sf_users(id) ON DELETE CASCADE,
      role TEXT NOT NULL DEFAULT 'participant' CHECK (role IN ('host', 'participant')),
      joined_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (meeting_id, user_id)
    );

    CREATE INDEX IF NOT EXISTS idx_sf_meeting_participants_user
      ON sf_meeting_participants(user_id);

    CREATE TABLE IF NOT EXISTS sf_meeting_notes (
      meeting_id UUID PRIMARY KEY REFERENCES sf_meetings(id) ON DELETE CASCADE,
      transcript TEXT,
      summary_json JSONB,
      updated_by_user_id UUID REFERENCES sf_users(id) ON DELETE SET NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS sf_action_items (
      id UUID PRIMARY KEY,
      user_id UUID NOT NULL REFERENCES sf_users(id) ON DELETE CASCADE,
      meeting_id UUID REFERENCES sf_meetings(id) ON DELETE SET NULL,
      client_key TEXT,
      title TEXT NOT NULL,
      details TEXT,
      due_at TIMESTAMPTZ,
      status TEXT NOT NULL DEFAULT 'Todo' CHECK (status IN ('Todo', 'Done')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_sf_action_items_user_id
      ON sf_action_items(user_id);
    CREATE INDEX IF NOT EXISTS idx_sf_action_items_status
      ON sf_action_items(status);
    CREATE INDEX IF NOT EXISTS idx_sf_action_items_due_at
      ON sf_action_items(due_at);

    CREATE TABLE IF NOT EXISTS sf_notifications (
      id UUID PRIMARY KEY,
      user_id UUID NOT NULL REFERENCES sf_users(id) ON DELETE CASCADE,
      actor_user_id UUID REFERENCES sf_users(id) ON DELETE SET NULL,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT,
      entity_type TEXT,
      entity_id TEXT,
      is_read BOOLEAN NOT NULL DEFAULT FALSE,
      read_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_sf_notifications_user_created
      ON sf_notifications(user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_sf_notifications_unread
      ON sf_notifications(user_id, is_read);

    CREATE TABLE IF NOT EXISTS sf_audit_events (
      id UUID PRIMARY KEY,
      actor_user_id UUID REFERENCES sf_users(id) ON DELETE SET NULL,
      actor_role TEXT,
      event_type TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'success',
      entity_type TEXT,
      entity_id TEXT,
      summary TEXT,
      metadata JSONB,
      request_method TEXT,
      request_path TEXT,
      request_ip TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_sf_audit_events_created
      ON sf_audit_events(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_sf_audit_events_actor
      ON sf_audit_events(actor_user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_sf_audit_events_event
      ON sf_audit_events(event_type, created_at DESC);

    CREATE TABLE IF NOT EXISTS sf_password_resets (
      id UUID PRIMARY KEY,
      user_id UUID NOT NULL REFERENCES sf_users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at TIMESTAMPTZ NOT NULL,
      used_at TIMESTAMPTZ,
      requested_ip TEXT,
      requested_ua TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_sf_password_resets_user_created
      ON sf_password_resets(user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_sf_password_resets_expires
      ON sf_password_resets(expires_at);
  `;
  await pool.query(schemaSql);

  const migrationSql = `
    DO $$
    DECLARE
      status_constraint RECORD;
    BEGIN
      FOR status_constraint IN
        SELECT c.conname
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE t.relname = 'sf_tasks'
          AND n.nspname = CURRENT_SCHEMA()
          AND c.contype = 'c'
          AND (
            c.conname ILIKE 'sf_tasks%status%check%'
            OR pg_get_constraintdef(c.oid) ILIKE '%status IN (%'
          )
      LOOP
        EXECUTE format(
          'ALTER TABLE sf_tasks DROP CONSTRAINT %I',
          status_constraint.conname
        );
      END LOOP;
    END
    $$;

    ALTER TABLE sf_tasks
      ADD CONSTRAINT sf_tasks_status_check
      CHECK (status IN ('Todo', 'In Progress', 'Submitted', 'Graded', 'Done'));

    DO $$
    DECLARE
      role_constraint RECORD;
    BEGIN
      FOR role_constraint IN
        SELECT c.conname
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE t.relname = 'sf_users'
          AND n.nspname = CURRENT_SCHEMA()
          AND c.contype = 'c'
          AND (
            c.conname ILIKE 'sf_users%role%check%'
            OR pg_get_constraintdef(c.oid) ILIKE '%role IN (%'
          )
      LOOP
        EXECUTE format(
          'ALTER TABLE sf_users DROP CONSTRAINT %I',
          role_constraint.conname
        );
      END LOOP;
    END
    $$;

    ALTER TABLE sf_users
      ADD CONSTRAINT sf_users_role_check
      CHECK (role IN ('student', 'parent', 'school', 'state', 'federal', 'admin'));

    ALTER TABLE sf_users
      ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'suspended')),
      ADD COLUMN IF NOT EXISTS suspended_reason TEXT,
      ADD COLUMN IF NOT EXISTS bio TEXT,
      ADD COLUMN IF NOT EXISTS avatar_url TEXT,
      ADD COLUMN IF NOT EXISTS phone TEXT,
      ADD COLUMN IF NOT EXISTS date_of_birth DATE,
      ADD COLUMN IF NOT EXISTS gender TEXT,
      ADD COLUMN IF NOT EXISTS address_line TEXT,
      ADD COLUMN IF NOT EXISTS guardian_name TEXT,
      ADD COLUMN IF NOT EXISTS bank_name TEXT,
      ADD COLUMN IF NOT EXISTS bank_account_name TEXT,
      ADD COLUMN IF NOT EXISTS bank_account_number TEXT,
      ADD COLUMN IF NOT EXISTS is_identity_verified BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS verified_by_user_id UUID REFERENCES sf_users(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS verified_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS parent_link_code TEXT,
      ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

    ALTER TABLE sf_schools
      ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'suspended')),
      ADD COLUMN IF NOT EXISTS suspended_reason TEXT,
      ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

    DROP INDEX IF EXISTS idx_sf_schools_status;
    CREATE INDEX IF NOT EXISTS idx_sf_schools_status
      ON sf_schools(status);

    ALTER TABLE sf_action_items
      ADD COLUMN IF NOT EXISTS client_key TEXT;

    ALTER TABLE sf_courses
      ADD COLUMN IF NOT EXISTS category TEXT NOT NULL DEFAULT 'General',
      ADD COLUMN IF NOT EXISTS level TEXT,
      ADD COLUMN IF NOT EXISTS credit_units INTEGER NOT NULL DEFAULT 3,
      ADD COLUMN IF NOT EXISTS pricing_type TEXT NOT NULL DEFAULT 'free',
      ADD COLUMN IF NOT EXISTS price_kobo BIGINT NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS owner_role TEXT,
      ADD COLUMN IF NOT EXISTS school_id UUID REFERENCES sf_schools(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS state_name TEXT,
      ADD COLUMN IF NOT EXISTS is_published BOOLEAN NOT NULL DEFAULT TRUE,
      ADD COLUMN IF NOT EXISTS is_archived BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

    ALTER TABLE sf_course_enrollments
      ADD COLUMN IF NOT EXISTS enrollment_type TEXT NOT NULL DEFAULT 'assigned',
      ADD COLUMN IF NOT EXISTS payment_status TEXT NOT NULL DEFAULT 'active',
      ADD COLUMN IF NOT EXISTS payment_mode TEXT,
      ADD COLUMN IF NOT EXISTS payment_reference TEXT,
      ADD COLUMN IF NOT EXISTS payment_evidence_url TEXT,
      ADD COLUMN IF NOT EXISTS paid_amount_kobo BIGINT NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS confirmed_by_user_id UUID REFERENCES sf_users(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

    ALTER TABLE sf_course_assessments
      ADD COLUMN IF NOT EXISTS weight_percent INTEGER NOT NULL DEFAULT 25,
      ADD COLUMN IF NOT EXISTS due_at TIMESTAMPTZ;

    DO $$
    DECLARE
      assessment_constraint RECORD;
    BEGIN
      FOR assessment_constraint IN
        SELECT c.conname
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE t.relname = 'sf_course_assessments'
          AND n.nspname = CURRENT_SCHEMA()
          AND c.contype = 'c'
          AND (
            c.conname = 'sf_course_assessments_type_check'
            OR
            c.conname ILIKE 'sf_course_assessments%assessment_type%check%'
            OR pg_get_constraintdef(c.oid) ILIKE '%assessment_type IN (%'
          )
      LOOP
        EXECUTE format(
          'ALTER TABLE sf_course_assessments DROP CONSTRAINT %I',
          assessment_constraint.conname
        );
      END LOOP;
    END
    $$;

    ALTER TABLE sf_course_assessments
      ADD CONSTRAINT sf_course_assessments_type_check
      CHECK (assessment_type IN ('assignment', 'test', 'project', 'exam', 'practice'));
  `;

  await pool.query(migrationSql);
  await pool.query(`
    UPDATE sf_courses
    SET owner_role = 'school'
    WHERE owner_role IS NULL
  `);
  await pool.query(`
    ALTER TABLE sf_courses
      ALTER COLUMN owner_role SET DEFAULT 'school'
  `);
  await pool.query(`
    ALTER TABLE sf_courses
      ALTER COLUMN owner_role SET NOT NULL
  `);
  await pool.query(`
    ALTER TABLE sf_courses
      DROP CONSTRAINT IF EXISTS sf_courses_owner_role_check
  `);
  await pool.query(`
    ALTER TABLE sf_courses
      ADD CONSTRAINT sf_courses_owner_role_check
      CHECK (owner_role IN ('school', 'state', 'federal'))
  `);
  await pool.query(`
    UPDATE sf_courses
    SET pricing_type = CASE
      WHEN COALESCE(price_kobo, 0) > 0 THEN 'paid'
      ELSE 'free'
    END
    WHERE pricing_type IS NULL OR pricing_type = ''
  `);
  await pool.query(`
    ALTER TABLE sf_courses
      ALTER COLUMN credit_units SET NOT NULL,
      ALTER COLUMN credit_units SET DEFAULT 3,
      ALTER COLUMN pricing_type SET NOT NULL,
      ALTER COLUMN pricing_type SET DEFAULT 'free',
      ALTER COLUMN price_kobo SET NOT NULL,
      ALTER COLUMN price_kobo SET DEFAULT 0
  `);
  await pool.query(`
    ALTER TABLE sf_courses
      DROP CONSTRAINT IF EXISTS sf_courses_pricing_type_check
  `);
  await pool.query(`
    ALTER TABLE sf_courses
      ADD CONSTRAINT sf_courses_pricing_type_check
      CHECK (pricing_type IN ('free', 'paid', 'bundle'))
  `);
  await pool.query(`
    UPDATE sf_course_enrollments
    SET payment_status = 'active'
    WHERE payment_status IS NULL OR payment_status = ''
  `);
  await pool.query(`
    ALTER TABLE sf_course_enrollments
      DROP CONSTRAINT IF EXISTS sf_course_enrollments_type_check
  `);
  await pool.query(`
    ALTER TABLE sf_course_enrollments
      ADD CONSTRAINT sf_course_enrollments_type_check
      CHECK (enrollment_type IN ('assigned', 'self_selected', 'bundle_selected'))
  `);
  await pool.query(`
    ALTER TABLE sf_course_enrollments
      DROP CONSTRAINT IF EXISTS sf_course_enrollments_payment_status_check
  `);
  await pool.query(`
    ALTER TABLE sf_course_enrollments
      ADD CONSTRAINT sf_course_enrollments_payment_status_check
      CHECK (payment_status IN ('active', 'pending_payment', 'pending_confirmation', 'rejected'))
  `);
  await pool.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'sf_course_bundle_items_course_fk'
      ) THEN
        ALTER TABLE sf_course_bundle_items
          ADD CONSTRAINT sf_course_bundle_items_course_fk
          FOREIGN KEY (course_id) REFERENCES sf_courses(id) ON DELETE CASCADE;
      END IF;
    END
    $$;
  `);
  await createIndexIfColumnsExist(pool, {
    tableName: "sf_users",
    columnNames: ["parent_link_code"],
    sql: `
      CREATE INDEX IF NOT EXISTS idx_sf_users_parent_link_code
        ON sf_users(parent_link_code)
    `,
  });
  await createIndexIfColumnsExist(pool, {
    tableName: "sf_action_items",
    columnNames: ["user_id", "client_key"],
    sql: `
      CREATE UNIQUE INDEX IF NOT EXISTS idx_sf_action_items_user_client_key
        ON sf_action_items(user_id, client_key)
    `,
  });
  await createIndexIfColumnsExist(pool, {
    tableName: "sf_courses",
    columnNames: ["pricing_type"],
    sql: `
      CREATE INDEX IF NOT EXISTS idx_sf_courses_pricing_type
        ON sf_courses(pricing_type)
    `,
  });
  await createIndexIfColumnsExist(pool, {
    tableName: "sf_course_enrollments",
    columnNames: ["student_id", "payment_status", "updated_at"],
    sql: `
      CREATE INDEX IF NOT EXISTS idx_sf_course_enrollments_status
        ON sf_course_enrollments(student_id, payment_status, updated_at DESC)
    `,
  });
  await createIndexIfColumnsExist(pool, {
    tableName: "sf_course_assessments",
    columnNames: ["due_at"],
    sql: `
      CREATE INDEX IF NOT EXISTS idx_sf_course_assessments_due
        ON sf_course_assessments(due_at)
    `,
  });

  // Admin platform schema: signup keys and key-use history.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS sf_signup_keys (
      id UUID PRIMARY KEY,
      role TEXT NOT NULL CHECK (role IN ('school', 'state', 'federal')),
      key_hash TEXT NOT NULL UNIQUE,
      key_label TEXT,
      state_name TEXT,
      school_id UUID REFERENCES sf_schools(id) ON DELETE SET NULL,
      expires_at TIMESTAMPTZ,
      max_uses INTEGER,
      use_count INTEGER NOT NULL DEFAULT 0,
      revoked_at TIMESTAMPTZ,
      created_by_user_id UUID REFERENCES sf_users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_sf_signup_keys_role
      ON sf_signup_keys(role);
    CREATE INDEX IF NOT EXISTS idx_sf_signup_keys_created_at
      ON sf_signup_keys(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_sf_signup_keys_revoked
      ON sf_signup_keys(revoked_at, expires_at);

    CREATE TABLE IF NOT EXISTS sf_signup_key_uses (
      id UUID PRIMARY KEY,
      signup_key_id UUID NOT NULL REFERENCES sf_signup_keys(id) ON DELETE CASCADE,
      used_by_user_id UUID NOT NULL REFERENCES sf_users(id) ON DELETE CASCADE,
      used_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      request_ip TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_sf_signup_key_uses_key_id
      ON sf_signup_key_uses(signup_key_id, used_at DESC);
    CREATE INDEX IF NOT EXISTS idx_sf_signup_key_uses_user
      ON sf_signup_key_uses(used_by_user_id);
  `);
}

const allowList = (process.env.CORS_ORIGINS || "")
  .split(",")
  .map((item) => item.trim())
  .filter(Boolean);

app.use(
  cors({
    origin(origin, callback) {
      if (!origin) return callback(null, true);
      if (allowList.includes("*")) return callback(null, true);
      if (allowList.includes(origin)) return callback(null, true);
      if (/^http:\/\/localhost:\d+$/.test(origin)) return callback(null, true);
      if (/^http:\/\/127\.0\.0\.1:\d+$/.test(origin))
        return callback(null, true);
      return callback(new Error(`CORS blocked: ${origin}`));
    },
  })
);

app.use(express.json({ limit: "12mb" }));

const auth = asyncRoute(async (req, res, next) => {
  const token = (req.headers.authorization || "")
    .replace("Bearer ", "")
    .trim();

  if (!token) {
    return res.status(401).json({ error: "Missing token" });
  }

  let payload;
  try {
    payload = jwt.verify(token, JWT_SECRET);
  } catch {
    return res.status(401).json({ error: "Invalid token" });
  }

  const user = await findUserById(payload.id);
  if (!user) return res.status(401).json({ error: "Invalid token" });
  if (user.status === "suspended") {
    return res.status(403).json({ error: "Account suspended. Contact support." });
  }

  req.user = user;
  return next();
});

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

app.post(
  "/auth/register",
  asyncRoute(async (req, res) => {
    const name = normalizeText(req.body.name);
    const email = normalizeEmail(req.body.email);
    const password = normalizeText(req.body.password);
    const role = normalizeRole(req.body.role);
    const providedSignupKey = normalizeText(
      req.body.signupKey ||
        req.body.schoolSignupKey ||
        req.body.stateSignupKey ||
        req.body.federalSignupKey
    );
    const rateKey = buildAuthRateLimitKey(req, email);
    const rateState = getAuthRateLimitState(rateKey);

    if (rateState.blocked) {
      return rejectTooManyAttempts(res, rateState.retryAfterMs);
    }

    if (!name || !email || !password || !role) {
      recordAuthFailure(rateKey);
      return res.status(400).json({ error: "Missing required fields" });
    }

    // Resolve scope fields early so signup-key validation can check them.
    let schoolId = normalizeOptionalText(req.body.schoolId);
    let stateName = normalizeOptionalText(req.body.stateName || req.body.state);
    let lgaName = normalizeOptionalText(req.body.lgaName || req.body.lga);
    let gradeLevel = normalizeOptionalText(req.body.grade);
    const relationshipLabel = normalizeOptionalText(req.body.relationshipLabel);
    const addressLine = normalizeOptionalText(
      req.body.addressLine || req.body.location
    );

    const privilegedCheck = await validatePrivilegedSignupKey(
      role,
      providedSignupKey,
      {
        stateName,
        schoolId,
        requestIp: requestIp(req),
      }
    );
    if (!privilegedCheck.ok) {
      recordAuthFailure(rateKey);
      return res.status(403).json({ error: privilegedCheck.error });
    }

    const existing = await pool.query(
      "SELECT id FROM sf_users WHERE email = $1 LIMIT 1",
      [email]
    );
    if (existing.rows.length) {
      recordAuthFailure(rateKey);
      return res.status(409).json({ error: "Email already registered" });
    }

    // Clear the initial optional value so the role-specific logic below
    // reassigns it properly (school registration may create a new school).
    schoolId = null;

    if (role === ROLE.STUDENT) {
      const requestedSchoolId = normalizeOptionalText(req.body.schoolId);
      if (!requestedSchoolId) {
        return res.status(400).json({ error: "Student registration requires school" });
      }

      const schoolResult = await pool.query(
        "SELECT * FROM sf_schools WHERE id = $1 LIMIT 1",
        [requestedSchoolId]
      );
      const school = schoolResult.rows[0];
      if (!school) {
        return res.status(400).json({ error: "School not found" });
      }
      schoolId = school.id;
      stateName = school.state_name;
      lgaName = school.lga_name;

      if (!stateName || !lgaName) {
        return res.status(400).json({
          error: "Selected school is missing state/LGA metadata",
        });
      }
    }

    if (role === ROLE.SCHOOL) {
      const schoolName = normalizeText(req.body.schoolName) || name;
      if (!schoolName || !stateName || !lgaName) {
        return res.status(400).json({
          error: "School registration requires school name, state, and LGA",
        });
      }

      const schoolLookup = await pool.query(
        `
          SELECT *
          FROM sf_schools
          WHERE LOWER(name) = LOWER($1)
            AND LOWER(state_name) = LOWER($2)
            AND LOWER(lga_name) = LOWER($3)
          LIMIT 1
        `,
        [schoolName, stateName, lgaName]
      );

      if (schoolLookup.rows.length) {
        schoolId = schoolLookup.rows[0].id;
        stateName = schoolLookup.rows[0].state_name;
        lgaName = schoolLookup.rows[0].lga_name;
      } else {
        const newSchoolId = makeId();
        await pool.query(
          `
            INSERT INTO sf_schools (id, name, state_name, lga_name, owner_user_id, created_at)
            VALUES ($1, $2, $3, $4, NULL, $5)
          `,
          [newSchoolId, schoolName, stateName, lgaName, nowIso()]
        );
        schoolId = newSchoolId;
      }
    }

    if (role === ROLE.STATE && !stateName) {
      return res
        .status(400)
        .json({ error: "State ministry registration requires a state" });
    }

    if (role === ROLE.PARENT) {
      if (!relationshipLabel || !stateName || !lgaName || !addressLine) {
        return res.status(400).json({
          error:
            "Parent registration requires relationship, state, LGA, and location/address",
        });
      }
    }

    if (role !== ROLE.STUDENT) {
      gradeLevel = null;
      // School operators must keep the school they registered/selected so
      // scoped listings (students, tasks, analytics) resolve correctly.
      if (role !== ROLE.SCHOOL) schoolId = null;
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const userId = makeId();
    const parentLinkCode = role === ROLE.STUDENT ? makeParentLinkCode(8) : null;

    await pool.query(
      `
        INSERT INTO sf_users (
          id, name, email, password_hash, role, school_id,
          state_name, lga_name, grade_level, parent_link_code, address_line, created_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
      `,
      [
        userId,
        name,
        email,
        passwordHash,
        role,
        schoolId,
        stateName,
        lgaName,
        gradeLevel,
        parentLinkCode,
        addressLine,
        nowIso(),
      ]
    );

    if (role === ROLE.SCHOOL && schoolId) {
      await pool.query(
        `
          UPDATE sf_schools
          SET owner_user_id = COALESCE(owner_user_id, $1)
          WHERE id = $2
        `,
        [userId, schoolId]
      );
    }

    // Record usage of a database-backed signup key.
    if (privilegedCheck.signupKeyId) {
      await pool.query(
        `
          INSERT INTO sf_signup_key_uses (
            id, signup_key_id, used_by_user_id, used_at, request_ip
          ) VALUES ($1, $2, $3, $4, $5)
        `,
        [makeId(), privilegedCheck.signupKeyId, userId, nowIso(), requestIp(req)]
      );
      await pool.query(
        `
          UPDATE sf_signup_keys
          SET use_count = use_count + 1, updated_at = $1
          WHERE id = $2
        `,
        [nowIso(), privilegedCheck.signupKeyId]
      );
    }

    let parentLinkResult = null;
    if (role === ROLE.PARENT) {
      const childEmail = normalizeEmail(req.body.childEmail);
      const childLinkCode = normalizeText(req.body.childLinkCode).toUpperCase();
      if (childEmail && childLinkCode) {
        const studentLookup = await pool.query(
          `
            SELECT id, name, date_of_birth, parent_link_code
            FROM sf_users
            WHERE email = $1
              AND role = 'student'
            LIMIT 1
          `,
          [childEmail]
        );
        const child = studentLookup.rows[0];
        if (
          child &&
          isUnder18Dob(child.date_of_birth) &&
          normalizeText(child.parent_link_code).toUpperCase() === childLinkCode
        ) {
          await pool.query(
            `
              INSERT INTO sf_parent_student_links (
                id, parent_user_id, student_user_id, relationship_label, is_active, created_at, updated_at
              )
              VALUES ($1,$2,$3,$4,TRUE,$5,$6)
              ON CONFLICT (parent_user_id, student_user_id)
              DO UPDATE
              SET
                relationship_label = COALESCE(EXCLUDED.relationship_label, sf_parent_student_links.relationship_label),
                is_active = TRUE,
                updated_at = EXCLUDED.updated_at
            `,
            [makeId(), userId, child.id, relationshipLabel, nowIso(), nowIso()]
          );
          parentLinkResult = {
            linked: true,
            studentId: child.id,
            studentName: child.name,
          };
        } else {
          parentLinkResult = {
            linked: false,
            reason: "Child linking was skipped due to invalid code or eligibility.",
          };
        }
      }
    }

    const user = await findUserById(userId);
    const token = signToken(user.id);
    clearAuthFailures(rateKey);
    safeAudit({
      actorUserId: user.id,
      actorRole: user.role,
      eventType: "auth.register",
      status: "success",
      entityType: "user",
      entityId: user.id,
      summary: `User registered with role ${user.role}.`,
      requestMethod: req.method,
      requestPath: req.originalUrl || req.path,
      requestIp: requestIp(req),
      metadata: {
        role: user.role,
        email: user.email,
        schoolId: user.school_id || null,
        stateName: user.state_name || null,
      },
    });

    return res.status(201).json({
      token,
      user: mapUser(user, { includeBankDetails: true }),
      parentLinkResult,
    });
  })
);

app.post(
  "/auth/login",
  asyncRoute(async (req, res) => {
    const email = normalizeEmail(req.body.email);
    const password = normalizeText(req.body.password);
    const rateKey = buildAuthRateLimitKey(req, email);
    const rateState = getAuthRateLimitState(rateKey);

    if (rateState.blocked) {
      return rejectTooManyAttempts(res, rateState.retryAfterMs);
    }

    if (!email || !password) {
      recordAuthFailure(rateKey);
      safeAudit({
        eventType: "auth.login",
        status: "rejected",
        summary: "Login attempt rejected due to missing email/password.",
        requestMethod: req.method,
        requestPath: req.originalUrl || req.path,
        requestIp: requestIp(req),
        metadata: { email },
      });
      return res.status(400).json({ error: "Email and password are required" });
    }

    const query = `
      SELECT
        u.*,
        s.name AS school_name,
        s.state_name AS school_state_name,
        s.lga_name AS school_lga_name
      FROM sf_users u
      LEFT JOIN sf_schools s ON s.id = u.school_id
      WHERE u.email = $1
      LIMIT 1
    `;
    const result = await pool.query(query, [email]);
    const user = result.rows[0];

    if (!user) {
      recordAuthFailure(rateKey);
      safeAudit({
        eventType: "auth.login",
        status: "rejected",
        summary: "Login failed: account not found.",
        requestMethod: req.method,
        requestPath: req.originalUrl || req.path,
        requestIp: requestIp(req),
        metadata: { email },
      });
      return res.status(401).json({ error: "Invalid credentials" });
    }

    const ok = await bcrypt.compare(password, user.password_hash);
    if (!ok) {
      recordAuthFailure(rateKey);
      safeAudit({
        actorUserId: user.id,
        actorRole: user.role,
        eventType: "auth.login",
        status: "rejected",
        entityType: "user",
        entityId: user.id,
        summary: "Login failed: invalid password.",
        requestMethod: req.method,
        requestPath: req.originalUrl || req.path,
        requestIp: requestIp(req),
        metadata: { email: user.email },
      });
      return res.status(401).json({ error: "Invalid credentials" });
    }

    if (user.status === "suspended") {
      recordAuthFailure(rateKey);
      safeAudit({
        actorUserId: user.id,
        actorRole: user.role,
        eventType: "auth.login",
        status: "rejected",
        entityType: "user",
        entityId: user.id,
        summary: "Login failed: account suspended.",
        requestMethod: req.method,
        requestPath: req.originalUrl || req.path,
        requestIp: requestIp(req),
        metadata: { email: user.email },
      });
      return res.status(403).json({ error: "Account suspended. Contact support." });
    }

    const token = signToken(user.id);
    clearAuthFailures(rateKey);
    safeAudit({
      actorUserId: user.id,
      actorRole: user.role,
      eventType: "auth.login",
      status: "success",
      entityType: "user",
      entityId: user.id,
      summary: "User login successful.",
      requestMethod: req.method,
      requestPath: req.originalUrl || req.path,
      requestIp: requestIp(req),
      metadata: { email: user.email },
    });
    return res.json({
      token,
      user: mapUser(user, { includeBankDetails: true }),
    });
  })
);

app.post(
  "/auth/forgot-password",
  asyncRoute(async (req, res) => {
    const email = normalizeEmail(req.body.email);
    const rateKey = buildAuthRateLimitKey(req, email);
    const rateState = getAuthRateLimitState(rateKey);

    if (rateState.blocked) {
      return rejectTooManyAttempts(res, rateState.retryAfterMs);
    }

    if (!email) {
      recordAuthFailure(rateKey);
      return res.status(400).json({ error: "Email is required" });
    }

    const genericResponse = {
      ok: true,
      message:
        "If an account exists for that email, a reset token has been generated.",
    };

    const userResult = await pool.query(
      "SELECT id FROM sf_users WHERE email = $1 LIMIT 1",
      [email]
    );
    const user = userResult.rows[0];

    if (!user) {
      clearAuthFailures(rateKey);
      return res.json(genericResponse);
    }

    const rawToken = crypto.randomBytes(32).toString("hex");
    const tokenHash = hashResetToken(rawToken);
    const expiresAt = new Date(
      Date.now() + RESET_PASSWORD_TOKEN_TTL_MINUTES * 60 * 1000
    ).toISOString();
    const userAgentHeader = req.headers["user-agent"];
    const requestedUserAgent = normalizeOptionalText(
      Array.isArray(userAgentHeader) ? userAgentHeader[0] : userAgentHeader
    );

    await pool.query(
      `
        UPDATE sf_password_resets
        SET used_at = $1
        WHERE user_id = $2
          AND used_at IS NULL
      `,
      [nowIso(), user.id]
    );

    await pool.query(
      `
        INSERT INTO sf_password_resets (
          id, user_id, token_hash, expires_at, requested_ip, requested_ua, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7)
      `,
      [
        makeId(),
        user.id,
        tokenHash,
        expiresAt,
        normalizeOptionalText(req.ip),
        requestedUserAgent,
        nowIso(),
      ]
    );

    clearAuthFailures(rateKey);

    if (AUTH_DEBUG_RESET) {
      safeAudit({
        actorUserId: user.id,
        actorRole: user.role,
        eventType: "auth.password_reset_requested",
        status: "success",
        entityType: "user",
        entityId: user.id,
        summary: "Password reset token requested (debug mode response includes token).",
        requestMethod: req.method,
        requestPath: req.originalUrl || req.path,
        requestIp: requestIp(req),
      });
      return res.json({
        ...genericResponse,
        debugResetToken: rawToken,
        debugResetLink: `${APP_BASE_URL}/?resetToken=${rawToken}`,
        expiresAt,
      });
    }

    safeAudit({
      actorUserId: user.id,
      actorRole: user.role,
      eventType: "auth.password_reset_requested",
      status: "success",
      entityType: "user",
      entityId: user.id,
      summary: "Password reset token requested.",
      requestMethod: req.method,
      requestPath: req.originalUrl || req.path,
      requestIp: requestIp(req),
    });

    return res.json(genericResponse);
  })
);

app.post(
  "/auth/reset-password",
  asyncRoute(async (req, res) => {
    const token = normalizeText(req.body.token);
    const newPassword = normalizeText(req.body.newPassword);

    if (!token || !newPassword) {
      return res.status(400).json({ error: "Reset token and new password are required" });
    }
    if (newPassword.length < 6) {
      return res
        .status(400)
        .json({ error: "New password must be at least 6 characters" });
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const tokenHash = hashResetToken(token);
      const resetLookup = await client.query(
        `
          SELECT id, user_id, expires_at
          FROM sf_password_resets
          WHERE token_hash = $1
            AND used_at IS NULL
          ORDER BY created_at DESC
          LIMIT 1
          FOR UPDATE
        `,
        [tokenHash]
      );
      const resetRecord = resetLookup.rows[0];

      if (!resetRecord) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "Reset token is invalid or expired" });
      }

      if (new Date(resetRecord.expires_at).getTime() <= Date.now()) {
        await client.query(
          "UPDATE sf_password_resets SET used_at = $1 WHERE id = $2",
          [nowIso(), resetRecord.id]
        );
        await client.query("COMMIT");
        return res.status(400).json({ error: "Reset token is invalid or expired" });
      }

      const passwordHash = await bcrypt.hash(newPassword, 10);
      const now = nowIso();

      await client.query(
        `
          UPDATE sf_users
          SET password_hash = $1, updated_at = $2
          WHERE id = $3
        `,
        [passwordHash, now, resetRecord.user_id]
      );
      await client.query(
        "UPDATE sf_password_resets SET used_at = $1 WHERE id = $2",
        [now, resetRecord.id]
      );
      await client.query(
        `
          UPDATE sf_password_resets
          SET used_at = $1
          WHERE user_id = $2
            AND id <> $3
            AND used_at IS NULL
        `,
        [now, resetRecord.user_id, resetRecord.id]
      );

      await client.query("COMMIT");
      const updatedUser = await findUserById(resetRecord.user_id);
      safeAudit({
        actorUserId: updatedUser?.id || resetRecord.user_id,
        actorRole: updatedUser?.role || null,
        eventType: "auth.password_reset_completed",
        status: "success",
        entityType: "user",
        entityId: resetRecord.user_id,
        summary: "Password reset completed successfully.",
        requestMethod: req.method,
        requestPath: req.originalUrl || req.path,
        requestIp: requestIp(req),
      });
      return res.json({
        ok: true,
        message: "Password reset successful. You can now sign in.",
      });
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  })
);

app.get(
  "/me",
  auth,
  asyncRoute(async (req, res) => {
    res.json({ user: mapUser(req.user, { includeBankDetails: true }) });
  })
);

app.put(
  "/me",
  auth,
  asyncRoute(async (req, res) => {
    const has = (key) => Object.prototype.hasOwnProperty.call(req.body, key);

    const name = has("name") ? normalizeText(req.body.name) : req.user.name;
    const email = has("email") ? normalizeEmail(req.body.email) : req.user.email;

    if (!name) return res.status(400).json({ error: "Name is required" });
    if (!email) return res.status(400).json({ error: "Email is required" });

    if (email !== req.user.email) {
      const existing = await pool.query(
        "SELECT id FROM sf_users WHERE email = $1 AND id <> $2 LIMIT 1",
        [email, req.user.id]
      );
      if (existing.rows.length) {
        return res.status(409).json({ error: "Email is already in use" });
      }
    }

    let schoolId = req.user.school_id;
    let stateName = req.user.state_name;
    let lgaName = req.user.lga_name;
    let gradeLevel = req.user.grade_level;
    const bio = has("bio") ? normalizeOptionalText(req.body.bio) : req.user.bio;
    const avatarUrl = has("avatarUrl")
      ? normalizeOptionalText(req.body.avatarUrl)
      : req.user.avatar_url;
    const phone = has("phone") ? normalizeOptionalText(req.body.phone) : req.user.phone;
    const gender = has("gender") ? normalizeOptionalText(req.body.gender) : req.user.gender;
    const addressLine = has("addressLine")
      ? normalizeOptionalText(req.body.addressLine)
      : req.user.address_line;
    const guardianName = has("guardianName")
      ? normalizeOptionalText(req.body.guardianName)
      : req.user.guardian_name;
    const bankName = has("bankName")
      ? normalizeOptionalText(req.body.bankName)
      : req.user.bank_name;
    const bankAccountName = has("bankAccountName")
      ? normalizeOptionalText(req.body.bankAccountName)
      : req.user.bank_account_name;
    const bankAccountNumber = has("bankAccountNumber")
      ? normalizeOptionalText(req.body.bankAccountNumber)
      : req.user.bank_account_number;
    let dateOfBirth = has("dateOfBirth")
      ? normalizeOptionalText(req.body.dateOfBirth)
      : req.user.date_of_birth;
    if (dateOfBirth) {
      const dob = new Date(dateOfBirth);
      if (Number.isNaN(dob.getTime())) {
        return res.status(400).json({ error: "Invalid date of birth format" });
      }
      dateOfBirth = dob.toISOString().slice(0, 10);
    }

    if (req.user.role === ROLE.STUDENT) {
      if (has("schoolId")) {
        const requestedSchoolId = normalizeOptionalText(req.body.schoolId);
        if (requestedSchoolId) {
          const schoolLookup = await pool.query(
            "SELECT id, state_name, lga_name FROM sf_schools WHERE id = $1 LIMIT 1",
            [requestedSchoolId]
          );
          const school = schoolLookup.rows[0];
          if (!school) {
            return res.status(400).json({ error: "Selected school was not found" });
          }
          schoolId = school.id;
          stateName = school.state_name;
          lgaName = school.lga_name;
        } else {
          schoolId = null;
          if (has("stateName")) {
            stateName = normalizeOptionalText(req.body.stateName);
          }
          if (has("lgaName")) {
            lgaName = normalizeOptionalText(req.body.lgaName);
          }
        }
      } else {
        if (!schoolId && has("stateName")) {
          stateName = normalizeOptionalText(req.body.stateName);
        }
        if (!schoolId && has("lgaName")) {
          lgaName = normalizeOptionalText(req.body.lgaName);
        }
      }

      if (has("grade")) {
        gradeLevel = normalizeOptionalText(req.body.grade);
      }
    } else if (req.user.role === ROLE.STATE) {
      if (has("stateName")) {
        stateName = normalizeOptionalText(req.body.stateName);
      }
      if (!stateName) {
        return res
          .status(400)
          .json({ error: "State ministry accounts must include a state" });
      }
      schoolId = null;
      lgaName = null;
      gradeLevel = null;
    } else if (req.user.role === ROLE.FEDERAL) {
      schoolId = null;
      stateName = null;
      lgaName = null;
      gradeLevel = null;
    } else {
      if (has("stateName")) {
        stateName = normalizeOptionalText(req.body.stateName);
      }
      if (has("lgaName")) {
        lgaName = normalizeOptionalText(req.body.lgaName);
      }
      gradeLevel = null;
    }

    const currentPassword = normalizeText(req.body.currentPassword);
    const newPassword = normalizeText(req.body.newPassword);

    let passwordHash = req.user.password_hash;
    if (newPassword) {
      if (newPassword.length < 6) {
        return res
          .status(400)
          .json({ error: "New password must be at least 6 characters" });
      }
      if (!currentPassword) {
        return res
          .status(400)
          .json({ error: "Current password is required to set a new password" });
      }

      const validCurrent = await bcrypt.compare(currentPassword, req.user.password_hash);
      if (!validCurrent) {
        return res.status(401).json({ error: "Current password is incorrect" });
      }

      passwordHash = await bcrypt.hash(newPassword, 10);
    }

    await pool.query(
      `
        UPDATE sf_users
        SET
          name = $1,
          email = $2,
          password_hash = $3,
          school_id = $4,
          state_name = $5,
          lga_name = $6,
          grade_level = $7,
          bio = $8,
          avatar_url = $9,
          phone = $10,
          date_of_birth = $11,
          gender = $12,
          address_line = $13,
          guardian_name = $14,
          bank_name = $15,
          bank_account_name = $16,
          bank_account_number = $17,
          updated_at = $18
        WHERE id = $19
      `,
      [
        name,
        email,
        passwordHash,
        schoolId,
        stateName,
        lgaName,
        gradeLevel,
        bio,
        avatarUrl,
        phone,
        dateOfBirth,
        gender,
        addressLine,
        guardianName,
        bankName,
        bankAccountName,
        bankAccountNumber,
        nowIso(),
        req.user.id,
      ]
    );

    const updatedUser = await findUserById(req.user.id);
    safeAudit({
      actorUserId: req.user.id,
      actorRole: req.user.role,
      eventType: "profile.updated",
      status: "success",
      entityType: "user",
      entityId: req.user.id,
      summary: "User profile updated.",
      requestMethod: req.method,
      requestPath: req.originalUrl || req.path,
      requestIp: requestIp(req),
    });
    return res.json({ user: mapUser(updatedUser, { includeBankDetails: true }) });
  })
);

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
  "/courses",
  auth,
  requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const courses = await listScopedCourses(req.user, {
      search: req.query.q,
      onlyPublished: req.user.role === ROLE.STUDENT,
    });
    return res.json(courses.map(mapCourse));
  })
);

app.get(
  "/courses/cgpa/me",
  auth,
  requireRole([ROLE.STUDENT]),
  asyncRoute(async (req, res) => {
    const gradingScale = normalizeText(req.query.scale).toLowerCase() === "us_4"
      ? "us_4"
      : "ng_5";
    const summary = await buildStudentCgpaSummary(req.user.id, { gradingScale });
    return res.json(summary);
  })
);

app.post(
  "/courses/:id/select",
  auth,
  requireRole([ROLE.STUDENT]),
  asyncRoute(async (req, res) => {
    const courseId = normalizeText(req.params.id);
    if (!courseId) return res.status(400).json({ error: "Course id is required" });

    const course = await fetchCourseById(courseId);
    if (!course) return res.status(404).json({ error: "Course was not found" });
    if (!canAccessCourse(req.user, course) || !course.is_published) {
      return res.status(403).json({ error: "Course is outside your selection scope" });
    }

    const existing = await fetchStudentCourseEnrollment(courseId, req.user.id);
    if (existing) {
      const paymentMode = normalizeOptionalText(req.body.paymentMode);
      const paymentReference = normalizeOptionalText(req.body.paymentReference);
      const paymentEvidenceUrl = normalizeOptionalText(req.body.paymentEvidenceUrl);
      const currentStatus = normalizeCourseEnrollmentStatus(
        existing.payment_status,
        "active"
      );
      if (currentStatus !== "active" && (paymentMode || paymentReference || paymentEvidenceUrl)) {
        const nextStatus = paymentMode ? "pending_confirmation" : currentStatus;
        await pool.query(
          `
            UPDATE sf_course_enrollments
            SET
              payment_mode = COALESCE($1, payment_mode),
              payment_reference = COALESCE($2, payment_reference),
              payment_evidence_url = COALESCE($3, payment_evidence_url),
              payment_status = $4,
              updated_at = $5
            WHERE course_id = $6
              AND student_id = $7
          `,
          [
            paymentMode,
            paymentReference,
            paymentEvidenceUrl,
            nextStatus,
            nowIso(),
            courseId,
            req.user.id,
          ]
        );
      }
      return res.json({
        ok: true,
        alreadySelected: true,
        paymentStatus:
          paymentMode && currentStatus !== "active"
            ? "pending_confirmation"
            : existing.payment_status || "active",
        enrollmentType: existing.enrollment_type || "self_selected",
      });
    }

    const pricingType = normalizeCoursePricingType(course.pricing_type, "free");
    const paymentMode = normalizeOptionalText(req.body.paymentMode);
    const paymentReference = normalizeOptionalText(req.body.paymentReference);
    const paymentEvidenceUrl = normalizeOptionalText(req.body.paymentEvidenceUrl);

    let paymentStatus = "active";
    if (pricingType === "paid" || pricingType === "bundle") {
      paymentStatus = paymentMode ? "pending_confirmation" : "pending_payment";
    }

    await pool.query(
      `
        INSERT INTO sf_course_enrollments (
          id, course_id, student_id, assigned_by_user_id, enrollment_type, payment_status,
          payment_mode, payment_reference, payment_evidence_url, paid_amount_kobo,
          created_at, updated_at
        )
        VALUES (
          $1,$2,$3,NULL,'self_selected',$4,
          $5,$6,$7,0,
          $8,$9
        )
      `,
      [
        makeId(),
        courseId,
        req.user.id,
        paymentStatus,
        paymentMode,
        paymentReference,
        paymentEvidenceUrl,
        nowIso(),
        nowIso(),
      ]
    );

    safeNotify([course.created_by_user_id], {
      actorUserId: req.user.id,
      type: "course_selected",
      title: "Course selection request",
      body:
        paymentStatus === "active"
          ? `${req.user.name || "Student"} selected ${course.title}.`
          : `${req.user.name || "Student"} selected ${course.title} and payment confirmation is pending.`,
      entityType: "course",
      entityId: course.id,
    });

    return res.status(201).json({
      ok: true,
      courseId: course.id,
      paymentStatus,
      pricingType,
      priceNaira: Number(course.price_kobo || 0) / 100,
    });
  })
);

app.post(
  "/courses",
  auth,
  requireRole([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const title = normalizeText(req.body.title);
    const description = normalizeOptionalText(req.body.description);
    const category = normalizeText(req.body.category) || "General";
    const level = normalizeOptionalText(req.body.level);
    const creditUnits = normalizeBoundedInteger(req.body.creditUnits, 3, 1, 10);
    let priceKobo = Math.max(
      0,
      Math.round(
        Number(req.body.priceKobo ?? Number(req.body.priceNaira || 0) * 100) || 0
      )
    );
    let pricingType = normalizeCoursePricingType(req.body.pricingType, "free");
    if (pricingType === "free") priceKobo = 0;
    if ((pricingType === "paid" || pricingType === "bundle") && priceKobo <= 0) {
      return res.status(400).json({
        error: "Paid/bundle courses must include a valid price.",
      });
    }
    const isPublished =
      req.body.isPublished === undefined ? true : Boolean(req.body.isPublished);
    const requestedStudentIds = normalizeIdArray(req.body.studentIds);

    if (!title) return res.status(400).json({ error: "Course title is required" });

    let schoolId = null;
    let stateName = null;
    const ownerRole = normalizeCourseOwnerRole(req.user.role, ROLE.SCHOOL);

    if (req.user.role === ROLE.SCHOOL) {
      if (!req.user.school_id) {
        return res.status(400).json({ error: "School account is missing school scope" });
      }
      schoolId = req.user.school_id;
      stateName = req.user.state_name || null;
    } else if (req.user.role === ROLE.STATE) {
      if (!req.user.state_name) {
        return res.status(400).json({ error: "State account is missing state scope" });
      }
      stateName = req.user.state_name;
    }

    const accessibleIds = requestedStudentIds.length
      ? await filterAccessibleStudentIds(req.user, requestedStudentIds)
      : [];

    if (accessibleIds.length !== requestedStudentIds.length) {
      return res.status(403).json({
        error: "One or more selected students are outside your scope",
      });
    }

    const client = await pool.connect();
    let courseId = null;
    try {
      await client.query("BEGIN");
      courseId = makeId();
      await client.query(
        `
          INSERT INTO sf_courses (
            id, title, description, category, level, credit_units, pricing_type, price_kobo,
            owner_role, created_by_user_id,
            school_id, state_name, is_published, is_archived, created_at, updated_at
          )
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,FALSE,$14,$15)
        `,
        [
          courseId,
          title,
          description,
          category,
          level,
          creditUnits,
          pricingType,
          priceKobo,
          ownerRole,
          req.user.id,
          schoolId,
          stateName,
          isPublished,
          nowIso(),
          nowIso(),
        ]
      );

      for (const studentId of accessibleIds) {
        await client.query(
          `
            INSERT INTO sf_course_enrollments (
              id, course_id, student_id, assigned_by_user_id, enrollment_type, payment_status,
              paid_amount_kobo, created_at, updated_at
            )
            VALUES ($1,$2,$3,$4,'assigned','active',0,$5,$6)
            ON CONFLICT (course_id, student_id) DO NOTHING
          `,
          [makeId(), courseId, studentId, req.user.id, nowIso(), nowIso()]
        );
      }

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    if (accessibleIds.length) {
      safeNotify(accessibleIds, {
        actorUserId: req.user.id,
        type: "course_assigned",
        title: "New course available",
        body: `${req.user.name || "Your teacher"} assigned "${title}" to you.`,
        entityType: "course",
        entityId: courseId,
      });
    }

    safeAudit({
      actorUserId: req.user.id,
      actorRole: req.user.role,
      eventType: "course.created",
      status: "success",
      entityType: "course",
      entityId: courseId,
      summary: `Created course "${title}".`,
      requestMethod: req.method,
      requestPath: req.originalUrl || req.path,
      requestIp: requestIp(req),
      metadata: {
        ownerRole,
        creditUnits,
        pricingType,
        priceNaira: priceKobo / 100,
        assignedStudents: accessibleIds.length,
      },
    });

    const row = await fetchCourseById(courseId);
    return res.status(201).json(mapCourse(row));
  })
);

app.put(
  "/courses/:id",
  auth,
  requireRole([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const courseId = normalizeText(req.params.id);
    if (!courseId) return res.status(400).json({ error: "Course id is required" });

    const course = await fetchCourseById(courseId);
    if (!course) return res.status(404).json({ error: "Course was not found" });
    if (!canManageCourse(req.user, course)) {
      return res.status(403).json({ error: "Course is outside your management scope" });
    }

    const has = (key) => Object.prototype.hasOwnProperty.call(req.body, key);
    const title = has("title") ? normalizeText(req.body.title) : course.title;
    const description = has("description")
      ? normalizeOptionalText(req.body.description)
      : course.description;
    const category = has("category")
      ? normalizeText(req.body.category) || "General"
      : course.category;
    const level = has("level") ? normalizeOptionalText(req.body.level) : course.level;
    const creditUnits = has("creditUnits")
      ? normalizeBoundedInteger(req.body.creditUnits, Number(course.credit_units || 3), 1, 10)
      : Number(course.credit_units || 3);
    let pricingType = has("pricingType")
      ? normalizeCoursePricingType(req.body.pricingType, course.pricing_type || "free")
      : normalizeCoursePricingType(course.pricing_type, "free");
    let priceKobo = has("priceKobo") || has("priceNaira")
      ? Math.max(
          0,
          Math.round(
            Number(req.body.priceKobo ?? Number(req.body.priceNaira || 0) * 100) || 0
          )
        )
      : Number(course.price_kobo || 0);
    if (pricingType === "free") priceKobo = 0;
    if ((pricingType === "paid" || pricingType === "bundle") && priceKobo <= 0) {
      return res.status(400).json({ error: "Paid/bundle courses need a valid price." });
    }
    const isPublished = has("isPublished")
      ? Boolean(req.body.isPublished)
      : Boolean(course.is_published);

    if (!title) return res.status(400).json({ error: "Course title is required" });

    const requestedStudentIds = has("studentIds")
      ? normalizeIdArray(req.body.studentIds)
      : null;
    let accessibleIds = [];
    if (requestedStudentIds) {
      accessibleIds = requestedStudentIds.length
        ? await filterAccessibleStudentIds(req.user, requestedStudentIds)
        : [];
      if (accessibleIds.length !== requestedStudentIds.length) {
        return res.status(403).json({
          error: "One or more selected students are outside your scope",
        });
      }
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      await client.query(
        `
          UPDATE sf_courses
          SET
            title = $1,
            description = $2,
            category = $3,
            level = $4,
            credit_units = $5,
            pricing_type = $6,
            price_kobo = $7,
            is_published = $8,
            updated_at = $9
          WHERE id = $10
        `,
        [
          title,
          description,
          category,
          level,
          creditUnits,
          pricingType,
          priceKobo,
          isPublished,
          nowIso(),
          courseId,
        ]
      );

      if (requestedStudentIds) {
        await client.query("DELETE FROM sf_course_enrollments WHERE course_id = $1", [
          courseId,
        ]);

        for (const studentId of accessibleIds) {
          await client.query(
            `
              INSERT INTO sf_course_enrollments (
                id, course_id, student_id, assigned_by_user_id, enrollment_type, payment_status,
                paid_amount_kobo, created_at, updated_at
              )
              VALUES ($1,$2,$3,$4,'assigned','active',0,$5,$6)
            `,
            [makeId(), courseId, studentId, req.user.id, nowIso(), nowIso()]
          );
        }
      }

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    safeAudit({
      actorUserId: req.user.id,
      actorRole: req.user.role,
      eventType: "course.updated",
      status: "success",
      entityType: "course",
      entityId: courseId,
      summary: `Updated course "${title}".`,
      requestMethod: req.method,
      requestPath: req.originalUrl || req.path,
      requestIp: requestIp(req),
      metadata: {
        published: isPublished,
        creditUnits,
        pricingType,
        priceNaira: priceKobo / 100,
        enrollmentCount: requestedStudentIds ? accessibleIds.length : undefined,
      },
    });

    const updated = await fetchCourseById(courseId);
    return res.json(mapCourse(updated));
  })
);

app.post(
  "/courses/:id/enrollments",
  auth,
  requireRole([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const courseId = normalizeText(req.params.id);
    const requestedStudentIds = normalizeIdArray(req.body.studentIds);
    const replaceMode = req.body.replace !== false;

    if (!courseId) return res.status(400).json({ error: "Course id is required" });
    if (!requestedStudentIds.length) {
      return res.status(400).json({ error: "Please select at least one student" });
    }

    const course = await fetchCourseById(courseId);
    if (!course) return res.status(404).json({ error: "Course was not found" });
    if (!canManageCourse(req.user, course)) {
      return res.status(403).json({ error: "Course is outside your management scope" });
    }

    const accessibleIds = await filterAccessibleStudentIds(req.user, requestedStudentIds);
    if (accessibleIds.length !== requestedStudentIds.length) {
      return res.status(403).json({
        error: "One or more selected students are outside your scope",
      });
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      if (replaceMode) {
        await client.query("DELETE FROM sf_course_enrollments WHERE course_id = $1", [
          courseId,
        ]);
      }

      for (const studentId of accessibleIds) {
        await client.query(
          `
            INSERT INTO sf_course_enrollments (
              id, course_id, student_id, assigned_by_user_id, enrollment_type, payment_status,
              paid_amount_kobo, created_at, updated_at
            )
            VALUES ($1,$2,$3,$4,'assigned','active',0,$5,$6)
            ON CONFLICT (course_id, student_id) DO NOTHING
          `,
          [makeId(), courseId, studentId, req.user.id, nowIso(), nowIso()]
        );
      }

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    safeNotify(accessibleIds, {
      actorUserId: req.user.id,
      type: "course_assigned",
      title: "Course enrollment updated",
      body: `${req.user.name || "Your teacher"} updated enrollment for "${course.title}".`,
      entityType: "course",
      entityId: courseId,
    });

    return res.json({
      ok: true,
      courseId,
      replaceMode,
      enrollments: await fetchCourseEnrollments(courseId),
    });
  })
);

app.post(
  "/courses/:id/enrollments/:studentId/confirm",
  auth,
  requireRole([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const courseId = normalizeText(req.params.id);
    const studentId = normalizeText(req.params.studentId);
    if (!courseId || !studentId) {
      return res.status(400).json({ error: "Course id and student id are required" });
    }

    const course = await fetchCourseById(courseId);
    if (!course) return res.status(404).json({ error: "Course was not found" });
    if (!canManageCourse(req.user, course)) {
      return res.status(403).json({ error: "Course is outside your management scope" });
    }

    const enrollment = await fetchStudentCourseEnrollment(courseId, studentId);
    if (!enrollment) {
      return res.status(404).json({ error: "Enrollment record was not found" });
    }

    const nextStatus = normalizeCourseEnrollmentStatus(req.body.status, "active");
    await pool.query(
      `
        UPDATE sf_course_enrollments
        SET
          payment_status = $1,
          confirmed_by_user_id = $2,
          confirmed_at = CASE WHEN $1 = 'active' THEN $3 ELSE confirmed_at END,
          updated_at = $4
        WHERE course_id = $5
          AND student_id = $6
      `,
      [nextStatus, req.user.id, nowIso(), nowIso(), courseId, studentId]
    );

    safeNotify([studentId], {
      actorUserId: req.user.id,
      type: "course_payment_confirmed",
      title: nextStatus === "active" ? "Course unlocked" : "Course payment update",
      body:
        nextStatus === "active"
          ? `Your selection for ${course.title} has been confirmed.`
          : `Your selection for ${course.title} is currently marked as ${nextStatus}.`,
      entityType: "course",
      entityId: courseId,
    });

    return res.json({ ok: true, courseId, studentId, paymentStatus: nextStatus });
  })
);

app.get(
  "/courses/:id",
  auth,
  requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const courseId = normalizeText(req.params.id);
    if (!courseId) return res.status(400).json({ error: "Course id is required" });

    const course = await fetchCourseById(courseId);
    if (!course) return res.status(404).json({ error: "Course was not found" });
    if (!canAccessCourse(req.user, course)) {
      return res.status(403).json({ error: "Course is outside your scope" });
    }

    const myEnrollment =
      req.user.role === ROLE.STUDENT
        ? await fetchStudentCourseEnrollment(course.id, req.user.id)
        : null;
    if (req.user.role === ROLE.STUDENT && !course.is_published) {
      return res.status(403).json({ error: "Course is not yet published" });
    }

    const [modules, assessments, enrollments, attempts] = await Promise.all([
      fetchCourseModules(course.id),
      fetchCourseAssessments(course.id, {
        includeDraft: req.user.role !== ROLE.STUDENT,
      }),
      req.user.role === ROLE.STUDENT ? Promise.resolve([]) : fetchCourseEnrollments(course.id),
      req.user.role === ROLE.STUDENT
        ? pool
            .query(
              `
                SELECT
                  a.*,
                  u.name AS student_name,
                  ass.title AS assessment_title
                FROM sf_course_attempts a
                JOIN sf_users u ON u.id = a.student_id
                JOIN sf_course_assessments ass ON ass.id = a.assessment_id
                WHERE a.course_id = $1
                  AND a.student_id = $2
                ORDER BY a.created_at DESC
                LIMIT 300
              `,
              [course.id, req.user.id]
            )
            .then((result) => result.rows.map(mapCourseAttempt))
        : Promise.resolve([]),
    ]);

    const enrollmentSummary = myEnrollment
      ? {
          paymentStatus: myEnrollment.payment_status || "active",
          paymentMode: myEnrollment.payment_mode || null,
          paymentReference: myEnrollment.payment_reference || null,
          paymentEvidenceUrl: myEnrollment.payment_evidence_url || null,
          enrollmentType: myEnrollment.enrollment_type || "self_selected",
          isActive: isCourseEnrollmentActive(myEnrollment),
          selectedAt: myEnrollment.created_at || null,
          updatedAt: myEnrollment.updated_at || myEnrollment.created_at || null,
        }
      : null;

    return res.json({
      course: mapCourse(course),
      modules: modules.map(mapCourseModule),
      assessments: assessments.map(mapCourseAssessment),
      enrollments,
      myAttempts: attempts,
      myEnrollment: enrollmentSummary,
      canAttemptAssessments:
        req.user.role !== ROLE.STUDENT || isCourseEnrollmentActive(myEnrollment),
    });
  })
);

app.post(
  "/courses/:id/modules",
  auth,
  requireRole([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const courseId = normalizeText(req.params.id);
    const title = normalizeText(req.body.title);
    const content = normalizeOptionalText(req.body.content);

    if (!courseId) return res.status(400).json({ error: "Course id is required" });
    if (!title) return res.status(400).json({ error: "Module title is required" });

    const course = await fetchCourseById(courseId);
    if (!course) return res.status(404).json({ error: "Course was not found" });
    if (!canManageCourse(req.user, course)) {
      return res.status(403).json({ error: "Course is outside your management scope" });
    }

    const maxOrderResult = await pool.query(
      `
        SELECT COALESCE(MAX(module_order), 0)::int AS max_order
        FROM sf_course_modules
        WHERE course_id = $1
      `,
      [courseId]
    );
    const defaultOrder = Number(maxOrderResult.rows[0]?.max_order || 0) + 1;
    const moduleOrder = normalizeBoundedInteger(
      req.body.moduleOrder,
      defaultOrder,
      1,
      500
    );

    const moduleId = makeId();
    await pool.query(
      `
        INSERT INTO sf_course_modules (
          id, course_id, title, content, module_order, created_by_user_id, created_at, updated_at
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
      `,
      [moduleId, courseId, title, content, moduleOrder, req.user.id, nowIso(), nowIso()]
    );
    await pool.query("UPDATE sf_courses SET updated_at = $1 WHERE id = $2", [nowIso(), courseId]);

    const created = await pool.query(
      "SELECT * FROM sf_course_modules WHERE id = $1 LIMIT 1",
      [moduleId]
    );
    return res.status(201).json(mapCourseModule(created.rows[0]));
  })
);

app.post(
  "/courses/:id/assessments",
  auth,
  requireRole([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const courseId = normalizeText(req.params.id);
    const title = normalizeText(req.body.title);
    const instructions = normalizeOptionalText(req.body.instructions);
    const assessmentType = normalizeAssessmentType(req.body.assessmentType, "assignment");
    const weightPercent = normalizeBoundedInteger(req.body.weightPercent, 25, 0, 100);
    const dueAt = parseOptionalDeadline(req.body.dueAt);
    const durationMinutes = normalizeBoundedInteger(req.body.durationMinutes, 30, 5, 360);
    const passMark = normalizeBoundedInteger(req.body.passMark, 50, 0, 100);
    const attemptsAllowed = normalizeBoundedInteger(req.body.attemptsAllowed, 1, 1, 20);
    const isPublished =
      req.body.isPublished === undefined ? true : Boolean(req.body.isPublished);

    if (!courseId) return res.status(400).json({ error: "Course id is required" });
    if (!title) return res.status(400).json({ error: "Assessment title is required" });
    if (dueAt === "invalid") {
      return res.status(400).json({ error: "Invalid due date format" });
    }

    const course = await fetchCourseById(courseId);
    if (!course) return res.status(404).json({ error: "Course was not found" });
    if (!canManageCourse(req.user, course)) {
      return res.status(403).json({ error: "Course is outside your management scope" });
    }

    let moduleId = normalizeOptionalText(req.body.moduleId);
    if (moduleId) {
      const moduleLookup = await pool.query(
        `
          SELECT id
          FROM sf_course_modules
          WHERE id = $1 AND course_id = $2
          LIMIT 1
        `,
        [moduleId, courseId]
      );
      if (!moduleLookup.rows[0]) {
        return res.status(400).json({ error: "Selected module was not found in this course" });
      }
    } else {
      moduleId = null;
    }

    const assessmentId = makeId();
    await pool.query(
      `
        INSERT INTO sf_course_assessments (
          id, course_id, module_id, title, instructions, assessment_type,
          weight_percent, due_at, duration_minutes, pass_mark, attempts_allowed,
          is_published, created_by_user_id, created_at, updated_at
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
      `,
      [
        assessmentId,
        courseId,
        moduleId,
        title,
        instructions,
        assessmentType,
        weightPercent,
        dueAt,
        durationMinutes,
        passMark,
        attemptsAllowed,
        isPublished,
        req.user.id,
        nowIso(),
        nowIso(),
      ]
    );
    await pool.query("UPDATE sf_courses SET updated_at = $1 WHERE id = $2", [nowIso(), courseId]);

    const created = await pool.query(
      `
        SELECT
          a.*,
          0::int AS question_count
        FROM sf_course_assessments a
        WHERE a.id = $1
        LIMIT 1
      `,
      [assessmentId]
    );
    return res.status(201).json(mapCourseAssessment(created.rows[0]));
  })
);

app.post(
  "/assessments/:id/questions",
  auth,
  requireRole([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const assessmentId = normalizeText(req.params.id);
    const prompt = normalizeText(req.body.prompt);
    const questionType = normalizeQuestionType(req.body.questionType, "mcq_single");
    const points = normalizeBoundedInteger(req.body.points, 1, 1, 100);
    const hasCustomQuestionOrder = Object.prototype.hasOwnProperty.call(
      req.body,
      "questionOrder"
    );
    let questionOrder = normalizeBoundedInteger(req.body.questionOrder, 1, 1, 1000);

    if (!assessmentId) {
      return res.status(400).json({ error: "Assessment id is required" });
    }
    if (!prompt) return res.status(400).json({ error: "Question prompt is required" });

    const assessment = await fetchAssessmentById(assessmentId);
    if (!assessment || assessment.is_archived) {
      return res.status(404).json({ error: "Assessment was not found" });
    }

    const course = await fetchCourseById(assessment.course_id);
    if (!course) return res.status(404).json({ error: "Course was not found" });
    if (!canManageCourse(req.user, course)) {
      return res.status(403).json({ error: "Course is outside your management scope" });
    }

    let options = [];
    if (Array.isArray(req.body.options)) {
      options = req.body.options.map((entry) => normalizeText(entry)).filter(Boolean);
    } else if (typeof req.body.options === "string") {
      options = req.body.options
        .split(/\r?\n/)
        .map((entry) => normalizeText(entry))
        .filter(Boolean);
    }

    if (questionType === "mcq_single" && options.length < 2) {
      return res.status(400).json({ error: "MCQ questions need at least 2 options" });
    }

    const correctAnswer = normalizeText(req.body.correctAnswer);
    if (!correctAnswer) {
      return res.status(400).json({ error: "Correct answer is required" });
    }

    if (
      questionType === "mcq_single" &&
      !options.some((entry) => entry.toLowerCase() === correctAnswer.toLowerCase())
    ) {
      return res.status(400).json({
        error: "Correct answer must match one of the provided options",
      });
    }

    if (!hasCustomQuestionOrder) {
      const maxOrder = await pool.query(
        `
          SELECT COALESCE(MAX(question_order), 0)::int AS max_order
          FROM sf_course_questions
          WHERE assessment_id = $1
        `,
        [assessmentId]
      );
      questionOrder = Number(maxOrder.rows[0]?.max_order || 0) + 1;
    }

    const questionId = makeId();
    await pool.query(
      `
        INSERT INTO sf_course_questions (
          id, assessment_id, question_order, prompt, question_type, options_json,
          correct_answer_text, points, created_at, updated_at
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
      `,
      [
        questionId,
        assessmentId,
        questionOrder,
        prompt,
        questionType,
        questionType === "mcq_single" ? options : [],
        correctAnswer,
        points,
        nowIso(),
        nowIso(),
      ]
    );

    const created = await pool.query(
      "SELECT * FROM sf_course_questions WHERE id = $1 LIMIT 1",
      [questionId]
    );
    return res.status(201).json(
      mapAssessmentQuestion(created.rows[0], { includeAnswer: true })
    );
  })
);

app.get(
  "/assessments/:id",
  auth,
  requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const assessmentId = normalizeText(req.params.id);
    if (!assessmentId) {
      return res.status(400).json({ error: "Assessment id is required" });
    }

    const assessment = await fetchAssessmentById(assessmentId);
    if (!assessment || assessment.is_archived) {
      return res.status(404).json({ error: "Assessment was not found" });
    }

    const course = await fetchCourseById(assessment.course_id);
    if (!course) return res.status(404).json({ error: "Course was not found" });
    if (!canAccessCourse(req.user, course)) {
      return res.status(403).json({ error: "Assessment is outside your scope" });
    }
    if (req.user.role === ROLE.STUDENT) {
      if (!course.is_published || !assessment.is_published) {
        return res.status(403).json({ error: "Assessment is not yet published" });
      }
      const enrollment = await fetchStudentCourseEnrollment(course.id, req.user.id);
      if (!enrollment) {
        return res.status(403).json({ error: "Select this course before attempting assessments." });
      }
      if (!isCourseEnrollmentActive(enrollment)) {
        return res.status(403).json({
          error: "Your course selection is pending payment/approval.",
        });
      }
    }

    const [questions, attempts] = await Promise.all([
      fetchAssessmentQuestions(assessment.id),
      req.user.role === ROLE.STUDENT
        ? fetchAssessmentAttempts(assessment.id, { studentId: req.user.id })
        : fetchAssessmentAttempts(assessment.id),
    ]);

    return res.json({
      assessment: mapCourseAssessment(assessment),
      questions: questions.map((row) =>
        mapAssessmentQuestion(row, { includeAnswer: req.user.role !== ROLE.STUDENT })
      ),
      attempts: attempts.map(mapCourseAttempt),
    });
  })
);

app.post(
  "/assessments/:id/attempts",
  auth,
  requireRole([ROLE.STUDENT]),
  asyncRoute(async (req, res) => {
    const assessmentId = normalizeText(req.params.id);
    if (!assessmentId) {
      return res.status(400).json({ error: "Assessment id is required" });
    }

    const assessment = await fetchAssessmentById(assessmentId);
    if (!assessment || assessment.is_archived) {
      return res.status(404).json({ error: "Assessment was not found" });
    }

    const course = await fetchCourseById(assessment.course_id);
    if (!course) return res.status(404).json({ error: "Course was not found" });
    if (!canAccessCourse(req.user, course)) {
      return res.status(403).json({ error: "Assessment is outside your scope" });
    }
    if (!course.is_published || !assessment.is_published) {
      return res.status(403).json({ error: "Assessment is not yet published" });
    }
    const enrollment = await fetchStudentCourseEnrollment(course.id, req.user.id);
    if (!enrollment) {
      return res.status(403).json({ error: "Select this course before submitting attempts." });
    }
    if (!isCourseEnrollmentActive(enrollment)) {
      return res.status(403).json({
        error: "Your course selection is pending payment/approval.",
      });
    }

    const attemptsSoFar = await countStudentAssessmentAttempts(assessment.id, req.user.id);
    if (attemptsSoFar >= Number(assessment.attempts_allowed || 1)) {
      return res.status(400).json({
        error: `Attempt limit reached (${assessment.attempts_allowed} max).`,
      });
    }

    const questions = await fetchAssessmentQuestions(assessment.id);
    if (!questions.length) {
      return res.status(400).json({ error: "Assessment has no questions yet" });
    }

    const rawAnswers =
      req.body.answers && typeof req.body.answers === "object" ? req.body.answers : {};

    let score = 0;
    let maxScore = 0;
    const savedAnswers = {};

    for (const question of questions) {
      const points = Number(question.points || 1);
      maxScore += points;
      const answerValue = normalizeText(rawAnswers[question.id]);
      savedAnswers[question.id] = answerValue;

      const expected = normalizeText(question.correct_answer_text).toLowerCase();
      if (answerValue && answerValue.toLowerCase() === expected) {
        score += points;
      }
    }

    const percent = maxScore ? Math.round((score / maxScore) * 100) : 0;
    const passed = percent >= Number(assessment.pass_mark || 50);
    const feedback = passed
      ? "Great attempt. You met the pass mark."
      : "Attempt submitted. Review the course materials and try again.";

    const attemptId = makeId();
    await pool.query(
      `
        INSERT INTO sf_course_attempts (
          id, course_id, assessment_id, student_id, answers_json, score, max_score,
          percent, passed, feedback, submitted_at, created_at, updated_at
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
      `,
      [
        attemptId,
        course.id,
        assessment.id,
        req.user.id,
        savedAnswers,
        score,
        maxScore,
        percent,
        passed,
        feedback,
        nowIso(),
        nowIso(),
        nowIso(),
      ]
    );

    safeAudit({
      actorUserId: req.user.id,
      actorRole: req.user.role,
      eventType: "assessment.attempt_submitted",
      status: "success",
      entityType: "assessment",
      entityId: assessment.id,
      summary: `Student submitted attempt for "${assessment.title}".`,
      requestMethod: req.method,
      requestPath: req.originalUrl || req.path,
      requestIp: requestIp(req),
      metadata: {
        score,
        maxScore,
        percent,
        passed,
      },
    });

    const attempt = await pool.query(
      `
        SELECT
          a.*,
          u.name AS student_name,
          ass.title AS assessment_title
        FROM sf_course_attempts a
        JOIN sf_users u ON u.id = a.student_id
        JOIN sf_course_assessments ass ON ass.id = a.assessment_id
        WHERE a.id = $1
        LIMIT 1
      `,
      [attemptId]
    );

    return res.status(201).json(mapCourseAttempt(attempt.rows[0]));
  })
);

app.get(
  "/course-bundles",
  auth,
  requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const bundles = await listScopedCourseBundles(req.user, {
      onlyPublished: req.user.role === ROLE.STUDENT,
    });
    const bundleIds = bundles.map((bundle) => bundle.id);
    if (!bundleIds.length) return res.json([]);

    const itemsResult = await pool.query(
      `
        SELECT
          i.bundle_id,
          c.*,
          creator.name AS created_by_name,
          s.name AS school_name,
          0::int AS module_count,
          0::int AS assessment_count,
          0::int AS enrolled_count,
          FALSE AS has_enrollments
        FROM sf_course_bundle_items i
        JOIN sf_courses c ON c.id = i.course_id
        JOIN sf_users creator ON creator.id = c.created_by_user_id
        LEFT JOIN sf_schools s ON s.id = c.school_id
        WHERE i.bundle_id = ANY($1::uuid[])
          AND c.is_archived = FALSE
          AND ($2::boolean = FALSE OR c.is_published = TRUE)
      `,
      [bundleIds, req.user.role === ROLE.STUDENT]
    );

    const byBundle = new Map();
    for (const item of itemsResult.rows) {
      if (!byBundle.has(item.bundle_id)) byBundle.set(item.bundle_id, []);
      byBundle.get(item.bundle_id).push(mapCourse(item));
    }

    return res.json(
      bundles.map((bundle) => ({
        ...mapCourseBundle(bundle),
        courses: byBundle.get(bundle.id) || [],
      }))
    );
  })
);

app.post(
  "/course-bundles",
  auth,
  requireRole([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const title = normalizeText(req.body.title);
    const description = normalizeOptionalText(req.body.description);
    const discountPercent = normalizeBoundedInteger(req.body.discountPercent, 10, 0, 90);
    const isPublished =
      req.body.isPublished === undefined ? true : Boolean(req.body.isPublished);
    const priceKobo = Math.max(
      0,
      Math.round(Number(req.body.priceKobo ?? Number(req.body.priceNaira || 0) * 100) || 0)
    );

    if (!title) return res.status(400).json({ error: "Bundle title is required" });

    let schoolId = null;
    let stateName = null;
    if (req.user.role === ROLE.SCHOOL) {
      if (!req.user.school_id) {
        return res.status(400).json({ error: "School account is missing school scope" });
      }
      schoolId = req.user.school_id;
      stateName = req.user.state_name || null;
    } else if (req.user.role === ROLE.STATE) {
      if (!req.user.state_name) {
        return res.status(400).json({ error: "State account is missing state scope" });
      }
      stateName = req.user.state_name;
    }

    const id = makeId();
    await pool.query(
      `
        INSERT INTO sf_course_bundles (
          id, title, description, owner_role, created_by_user_id,
          school_id, state_name, discount_percent, price_kobo, is_published,
          created_at, updated_at
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
      `,
      [
        id,
        title,
        description,
        req.user.role,
        req.user.id,
        schoolId,
        stateName,
        discountPercent,
        priceKobo,
        isPublished,
        nowIso(),
        nowIso(),
      ]
    );
    const created = await fetchCourseBundleById(id);
    return res.status(201).json(mapCourseBundle(created));
  })
);

app.post(
  "/course-bundles/:id/items",
  auth,
  requireRole([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const bundleId = normalizeText(req.params.id);
    const courseIds = normalizeIdArray(req.body.courseIds);
    const replaceMode = req.body.replace !== false;

    if (!bundleId) return res.status(400).json({ error: "Bundle id is required" });
    if (!courseIds.length) return res.status(400).json({ error: "Select at least one course" });

    const bundle = await fetchCourseBundleById(bundleId);
    if (!bundle) return res.status(404).json({ error: "Bundle was not found" });
    if (!canManageBundle(req.user, bundle)) {
      return res.status(403).json({ error: "Bundle is outside your management scope" });
    }

    const courses = [];
    for (const courseId of courseIds) {
      const course = await fetchCourseById(courseId);
      if (!course || !canManageCourse(req.user, course)) {
        return res.status(403).json({ error: "One or more courses are outside your scope" });
      }
      courses.push(course);
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      if (replaceMode) {
        await client.query("DELETE FROM sf_course_bundle_items WHERE bundle_id = $1", [bundleId]);
      }
      for (const course of courses) {
        await client.query(
          `
            INSERT INTO sf_course_bundle_items (bundle_id, course_id, created_at)
            VALUES ($1,$2,$3)
            ON CONFLICT (bundle_id, course_id) DO NOTHING
          `,
          [bundleId, course.id, nowIso()]
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    return res.json({
      ok: true,
      bundle: mapCourseBundle(await fetchCourseBundleById(bundleId)),
      courses: (await fetchBundleCourses(bundleId)).map(mapCourse),
    });
  })
);

app.post(
  "/course-bundles/:id/select",
  auth,
  requireRole([ROLE.STUDENT]),
  asyncRoute(async (req, res) => {
    const bundleId = normalizeText(req.params.id);
    if (!bundleId) return res.status(400).json({ error: "Bundle id is required" });

    const bundle = await fetchCourseBundleById(bundleId);
    if (!bundle) return res.status(404).json({ error: "Bundle was not found" });
    if (!canAccessCourse(req.user, bundle) || !bundle.is_published) {
      return res.status(403).json({ error: "Bundle is outside your selection scope" });
    }

    const bundleCourses = (await fetchBundleCourses(bundleId)).filter(
      (course) => course.is_published && canAccessCourse(req.user, course)
    );
    if (!bundleCourses.length) {
      return res.status(400).json({ error: "Bundle has no available courses to select" });
    }

    const sumCoursePriceKobo = bundleCourses.reduce(
      (sum, course) => sum + Number(course.price_kobo || 0),
      0
    );
    const discountedKobo = Math.max(
      0,
      Math.round(sumCoursePriceKobo * (1 - Number(bundle.discount_percent || 0) / 100))
    );
    const bundlePriceKobo = Math.max(Number(bundle.price_kobo || 0), discountedKobo);

    const paymentMode = normalizeOptionalText(req.body.paymentMode);
    const paymentReference = normalizeOptionalText(req.body.paymentReference);
    const paymentEvidenceUrl = normalizeOptionalText(req.body.paymentEvidenceUrl);
    const paymentStatus =
      bundlePriceKobo > 0
        ? paymentMode
          ? "pending_confirmation"
          : "pending_payment"
        : "active";

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      for (const course of bundleCourses) {
        await client.query(
          `
            INSERT INTO sf_course_enrollments (
              id, course_id, student_id, assigned_by_user_id, enrollment_type, payment_status,
              payment_mode, payment_reference, payment_evidence_url, paid_amount_kobo,
              created_at, updated_at
            )
            VALUES ($1,$2,$3,NULL,'bundle_selected',$4,$5,$6,$7,0,$8,$9)
            ON CONFLICT (course_id, student_id)
            DO UPDATE
            SET
              enrollment_type = EXCLUDED.enrollment_type,
              payment_status = CASE
                WHEN sf_course_enrollments.payment_status = 'active' THEN 'active'
                ELSE EXCLUDED.payment_status
              END,
              payment_mode = EXCLUDED.payment_mode,
              payment_reference = EXCLUDED.payment_reference,
              payment_evidence_url = EXCLUDED.payment_evidence_url,
              updated_at = EXCLUDED.updated_at
          `,
          [
            makeId(),
            course.id,
            req.user.id,
            paymentStatus,
            paymentMode,
            paymentReference,
            paymentEvidenceUrl,
            nowIso(),
            nowIso(),
          ]
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    return res.status(201).json({
      ok: true,
      bundleId,
      selectedCourses: bundleCourses.length,
      paymentStatus,
      bundlePriceNaira: bundlePriceKobo / 100,
      discountPercent: Number(bundle.discount_percent || 0),
    });
  })
);

app.get(
  "/directory/users",
  auth,
  requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const users = await listAccessibleUsers(req.user, {
      query: req.query.q,
      includeSelf: true,
    });
    res.json(users.map(mapUser));
  })
);

app.get(
  "/chat/messages",
  auth,
  requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const withUserId = normalizeOptionalText(req.query.withUserId);
    const requestedLimit = Number(req.query.limit);
    const limit = Number.isFinite(requestedLimit)
      ? Math.max(1, Math.min(500, Math.round(requestedLimit)))
      : 200;

    if (withUserId) {
      const recipients = await listAccessibleUsers(req.user, {
        ids: [withUserId],
        includeSelf: false,
      });
      if (!recipients.some((entry) => entry.id === withUserId)) {
        return res
          .status(403)
          .json({ error: "Chat target is outside your scope" });
      }

      await pool.query(
        `
          UPDATE sf_messages
          SET read_at = COALESCE(read_at, $1)
          WHERE sender_user_id = $2
            AND recipient_user_id = $3
            AND read_at IS NULL
        `,
        [nowIso(), withUserId, req.user.id]
      );

      const threadQuery = `
        SELECT
          m.*,
          sender.name AS sender_name,
          recipient.name AS recipient_name
        FROM sf_messages m
        JOIN sf_users sender ON sender.id = m.sender_user_id
        JOIN sf_users recipient ON recipient.id = m.recipient_user_id
        WHERE
          (m.sender_user_id = $1 AND m.recipient_user_id = $2)
          OR
          (m.sender_user_id = $2 AND m.recipient_user_id = $1)
        ORDER BY m.created_at DESC
        LIMIT $3
      `;
      const threadResult = await pool.query(threadQuery, [
        req.user.id,
        withUserId,
        limit,
      ]);

      return res.json(threadResult.rows.reverse().map(mapMessage));
    }

    const recentQuery = `
      SELECT
        m.*,
        sender.name AS sender_name,
        recipient.name AS recipient_name
      FROM sf_messages m
      JOIN sf_users sender ON sender.id = m.sender_user_id
      JOIN sf_users recipient ON recipient.id = m.recipient_user_id
      WHERE m.sender_user_id = $1 OR m.recipient_user_id = $1
      ORDER BY m.created_at DESC
      LIMIT $2
    `;
    const recentResult = await pool.query(recentQuery, [req.user.id, limit]);
    return res.json(recentResult.rows.map(mapMessage));
  })
);

app.post(
  "/chat/messages",
  auth,
  requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const body = normalizeText(req.body.body);
    if (!body) return res.status(400).json({ error: "Message body is required" });
    if (body.length > 4000) {
      return res
        .status(400)
        .json({ error: "Message body must be 4000 characters or less" });
    }

    const singleRecipient = normalizeOptionalText(req.body.recipientId);
    const multipleRecipients = normalizeIdArray(req.body.recipientIds);
    let recipientIds = singleRecipient ? [singleRecipient] : [];
    recipientIds = [...recipientIds, ...multipleRecipients];
    recipientIds = Array.from(
      new Set(recipientIds.filter((id) => id && id !== req.user.id))
    );

    if (!recipientIds.length) {
      return res
        .status(400)
        .json({ error: "Provide at least one recipient user" });
    }

    const recipients = await listAccessibleUsers(req.user, {
      ids: recipientIds,
      includeSelf: false,
    });
    if (recipients.length !== recipientIds.length) {
      return res
        .status(403)
        .json({ error: "One or more recipients are outside your scope" });
    }

    const isBroadcast = recipientIds.length > 1;
    const insertedIds = [];

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      for (const recipientId of recipientIds) {
        const messageId = makeId();
        insertedIds.push(messageId);
        await client.query(
          `
            INSERT INTO sf_messages (
              id,
              sender_user_id,
              recipient_user_id,
              body,
              is_broadcast,
              created_at
            )
            VALUES ($1, $2, $3, $4, $5, $6)
          `,
          [messageId, req.user.id, recipientId, body, isBroadcast, nowIso()]
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    const insertedQuery = `
      SELECT
        m.*,
        sender.name AS sender_name,
        recipient.name AS recipient_name
      FROM sf_messages m
      JOIN sf_users sender ON sender.id = m.sender_user_id
      JOIN sf_users recipient ON recipient.id = m.recipient_user_id
      WHERE m.id::text = ANY($1::text[])
      ORDER BY m.created_at ASC
    `;
    const insertedResult = await pool.query(insertedQuery, [insertedIds]);

    const preview =
      body.length > 160 ? `${body.slice(0, 157)}...` : body;
    safeNotify(recipientIds, {
      actorUserId: req.user.id,
      type: isBroadcast ? "broadcast_message" : "direct_message",
      title: isBroadcast
        ? `Broadcast from ${req.user.name}`
        : `New message from ${req.user.name}`,
      body: preview,
      entityType: "chat",
      entityId: insertedIds[0] || null,
    });

    return res.status(201).json(insertedResult.rows.map(mapMessage));
  })
);

app.get(
  "/meetings",
  auth,
  requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const meetings = await listMeetingsForUser(req.user.id);
    const meetingIds = meetings.map((entry) => entry.id);
    const participantRows = await fetchMeetingParticipants(meetingIds);

    const participantsByMeeting = {};
    for (const row of participantRows) {
      if (!participantsByMeeting[row.meeting_id]) {
        participantsByMeeting[row.meeting_id] = [];
      }
      participantsByMeeting[row.meeting_id].push({
        ...mapUser(row),
        meetingRole: row.participant_role,
        joinedAt: row.joined_at || null,
      });
    }

    const payload = meetings.map((meeting) =>
      mapMeeting(meeting, participantsByMeeting[meeting.id] || [])
    );
    res.json(payload);
  })
);

app.post(
  "/meetings",
  auth,
  requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const title = normalizeText(req.body.title);
    if (!title) return res.status(400).json({ error: "Meeting title is required" });

    const description = normalizeOptionalText(req.body.description);
    const scheduledFor = parseOptionalDeadline(req.body.scheduledFor);
    if (scheduledFor === "invalid") {
      return res.status(400).json({ error: "Invalid scheduled time format" });
    }
    if (!scheduledFor) {
      return res
        .status(400)
        .json({ error: "Meeting scheduled time is required" });
    }

    const durationCandidate = Number(req.body.durationMinutes);
    const durationMinutes = Number.isFinite(durationCandidate)
      ? Math.max(15, Math.min(480, Math.round(durationCandidate)))
      : 45;

    const requestedParticipantIds = normalizeIdArray(req.body.participantIds).filter(
      (id) => id !== req.user.id
    );
    const scopedParticipants = requestedParticipantIds.length
      ? await listAccessibleUsers(req.user, {
          ids: requestedParticipantIds,
          includeSelf: false,
        })
      : [];

    if (scopedParticipants.length !== requestedParticipantIds.length) {
      return res
        .status(403)
        .json({ error: "One or more meeting participants are outside your scope" });
    }

    const meetingId = makeId();
    const roomKey = `studyflow-${crypto.randomBytes(6).toString("hex")}`;
    const participantIds = [req.user.id, ...scopedParticipants.map((u) => u.id)];

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `
          INSERT INTO sf_meetings (
            id,
            room_key,
            title,
            description,
            host_user_id,
            scheduled_for,
            duration_minutes,
            created_at,
            updated_at
          )
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
        `,
        [
          meetingId,
          roomKey,
          title,
          description,
          req.user.id,
          scheduledFor,
          durationMinutes,
          nowIso(),
          nowIso(),
        ]
      );

      for (const participantId of participantIds) {
        await client.query(
          `
            INSERT INTO sf_meeting_participants (
              meeting_id,
              user_id,
              role,
              created_at
            )
            VALUES ($1,$2,$3,$4)
            ON CONFLICT (meeting_id, user_id) DO NOTHING
          `,
          [
            meetingId,
            participantId,
            participantId === req.user.id ? "host" : "participant",
            nowIso(),
          ]
        );
      }

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    const meeting = await fetchMeetingById(meetingId);
    const participantRows = await fetchMeetingParticipants([meetingId]);
    const participants = participantRows.map((row) => ({
      ...mapUser(row),
      meetingRole: row.participant_role,
      joinedAt: row.joined_at || null,
    }));

    const participantNotifyIds = participantIds.filter((id) => id !== req.user.id);
    safeNotify(participantNotifyIds, {
      actorUserId: req.user.id,
      type: "meeting_created",
      title: `New meeting: ${title.slice(0, 120)}`,
      body: `${req.user.name} scheduled a meeting for ${scheduledFor}.`,
      entityType: "meeting",
      entityId: meetingId,
    });

    return res.status(201).json(mapMeeting(meeting, participants));
  })
);

app.get(
  "/meetings/:id",
  auth,
  requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const meetingId = normalizeText(req.params.id);
    const meeting = await fetchMeetingById(meetingId);
    if (!meeting) return res.status(404).json({ error: "Meeting not found" });

    const allowed = await isMeetingParticipant(meetingId, req.user.id);
    if (!allowed) {
      return res.status(403).json({ error: "Meeting is outside your scope" });
    }

    const participantRows = await fetchMeetingParticipants([meetingId]);
    const participants = participantRows.map((row) => ({
      ...mapUser(row),
      meetingRole: row.participant_role,
      joinedAt: row.joined_at || null,
    }));
    return res.json(mapMeeting(meeting, participants));
  })
);

app.post(
  "/meetings/:id/join",
  auth,
  requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const meetingId = normalizeText(req.params.id);
    const meeting = await fetchMeetingById(meetingId);
    if (!meeting) return res.status(404).json({ error: "Meeting not found" });

    const allowed = await isMeetingParticipant(meetingId, req.user.id);
    if (!allowed) {
      return res.status(403).json({ error: "Meeting is outside your scope" });
    }

    await pool.query(
      `
        UPDATE sf_meeting_participants
        SET joined_at = COALESCE(joined_at, $1)
        WHERE meeting_id = $2
          AND user_id = $3
      `,
      [nowIso(), meetingId, req.user.id]
    );

    return res.json({
      ok: true,
      joinUrl: `${JITSI_BASE_URL}/${encodeURIComponent(meeting.room_key)}`,
    });
  })
);

app.put(
  "/meetings/:id/notes",
  auth,
  requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const meetingId = normalizeText(req.params.id);
    const meeting = await fetchMeetingById(meetingId);
    if (!meeting) return res.status(404).json({ error: "Meeting not found" });

    const allowed = await isMeetingParticipant(meetingId, req.user.id);
    if (!allowed) {
      return res.status(403).json({ error: "Meeting is outside your scope" });
    }

    const transcript =
      typeof req.body.transcript === "string"
        ? req.body.transcript.trim()
        : "";

    const summary = req.body.summary;
    if (
      summary !== null &&
      summary !== undefined &&
      (typeof summary !== "object" || Array.isArray(summary))
    ) {
      return res.status(400).json({ error: "Summary must be an object or null" });
    }

    await pool.query(
      `
        INSERT INTO sf_meeting_notes (
          meeting_id,
          transcript,
          summary_json,
          updated_by_user_id,
          updated_at
        )
        VALUES ($1, $2, $3::jsonb, $4, $5)
        ON CONFLICT (meeting_id)
        DO UPDATE
        SET
          transcript = EXCLUDED.transcript,
          summary_json = EXCLUDED.summary_json,
          updated_by_user_id = EXCLUDED.updated_by_user_id,
          updated_at = EXCLUDED.updated_at
      `,
      [
        meetingId,
        transcript || null,
        summary ? JSON.stringify(summary) : null,
        req.user.id,
        nowIso(),
      ]
    );

    const updatedMeeting = await fetchMeetingById(meetingId);
    const participantRows = await fetchMeetingParticipants([meetingId]);
    const participants = participantRows.map((row) => ({
      ...mapUser(row),
      meetingRole: row.participant_role,
      joinedAt: row.joined_at || null,
    }));

    const participantNotifyIds = participants
      .map((entry) => entry.id)
      .filter((id) => id && id !== req.user.id);
    safeNotify(participantNotifyIds, {
      actorUserId: req.user.id,
      type: "meeting_report_updated",
      title: `Meeting report updated: ${updatedMeeting?.title || "Meeting"}`,
      body: `${req.user.name} updated transcript/summary for this meeting.`,
      entityType: "meeting",
      entityId: meetingId,
    });

    return res.json(mapMeeting(updatedMeeting, participants));
  })
);

app.get(
  "/meetings/:id/calendar.ics",
  auth,
  requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const meetingId = normalizeText(req.params.id);
    const meeting = await fetchMeetingById(meetingId);
    if (!meeting) return res.status(404).json({ error: "Meeting not found" });

    const allowed = await isMeetingParticipant(meetingId, req.user.id);
    if (!allowed) {
      return res.status(403).json({ error: "Meeting is outside your scope" });
    }

    const calendar = buildMeetingCalendarIcs(meeting);
    if (!calendar) {
      return res.status(400).json({ error: "Meeting is missing a valid start time" });
    }

    const filename =
      (meeting.title || "studyflow-meeting")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "") || "studyflow-meeting";

    res.setHeader("Content-Type", "text/calendar; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${filename}.ics"`
    );
    return res.send(calendar);
  })
);

app.get(
  "/action-items",
  auth,
  requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const rows = await fetchActionItemsByUser(req.user.id, {
      meetingId: req.query.meetingId,
      status: req.query.status,
    });
    return res.json(rows.map(mapActionItem));
  })
);

app.post(
  "/action-items",
  auth,
  requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const title = normalizeText(req.body.title);
    if (!title) return res.status(400).json({ error: "Title is required" });
    if (title.length > 240) {
      return res
        .status(400)
        .json({ error: "Title must be 240 characters or less" });
    }

    const details = normalizeOptionalText(req.body.details);
    const dueAt = parseOptionalDeadline(req.body.dueAt);
    if (dueAt === "invalid") {
      return res.status(400).json({ error: "Invalid due date format" });
    }

    const meetingId = normalizeOptionalText(req.body.meetingId);
    if (meetingId) {
      const allowed = await isMeetingParticipant(meetingId, req.user.id);
      if (!allowed) {
        return res.status(403).json({ error: "Meeting is outside your scope" });
      }
    }

    const status = normalizeText(req.body.status) === "Done" ? "Done" : "Todo";
    const now = nowIso();
    const rawClientKey = normalizeActionClientKey(req.body.clientKey);
    const clientKey =
      rawClientKey ||
      deriveActionClientKey({
        userId: req.user.id,
        meetingId,
        title,
        dueAt,
      });
    const itemId = makeId();

    const upsert = await pool.query(
      `
        INSERT INTO sf_action_items (
          id,
          user_id,
          meeting_id,
          client_key,
          title,
          details,
          due_at,
          status,
          created_at,
          updated_at
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
        ON CONFLICT (user_id, client_key)
        DO UPDATE
        SET
          meeting_id = EXCLUDED.meeting_id,
          title = EXCLUDED.title,
          details = EXCLUDED.details,
          due_at = EXCLUDED.due_at,
          status = EXCLUDED.status,
          updated_at = EXCLUDED.updated_at
        RETURNING id
      `,
      [
        itemId,
        req.user.id,
        meetingId,
        clientKey,
        title,
        details,
        dueAt,
        status,
        now,
        now,
      ]
    );

    const created = await fetchActionItemById(upsert.rows[0].id);
    return res.status(201).json(mapActionItem(created));
  })
);

app.post(
  "/action-items/bulk",
  auth,
  requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const items = Array.isArray(req.body.items) ? req.body.items : [];
    if (!items.length) {
      return res.status(400).json({ error: "At least one item is required" });
    }
    if (items.length > 100) {
      return res.status(400).json({ error: "Maximum 100 items per request" });
    }

    const meetingIds = normalizeIdArray(items.map((entry) => entry?.meetingId));
    for (const meetingId of meetingIds) {
      const allowed = await isMeetingParticipant(meetingId, req.user.id);
      if (!allowed) {
        return res
          .status(403)
          .json({ error: "One or more meetings are outside your scope" });
      }
    }

    const client = await pool.connect();
    const syncedIds = [];
    let createdCount = 0;
    let updatedCount = 0;
    let skippedCount = 0;
    const syncedMeetingIds = new Set();

    try {
      await client.query("BEGIN");
      for (const item of items) {
        const title = normalizeText(item?.title);
        if (!title) {
          skippedCount += 1;
          continue;
        }

        const details = normalizeOptionalText(item?.details);
        const dueAt = parseOptionalDeadline(item?.dueAt);
        if (dueAt === "invalid") {
          await client.query("ROLLBACK");
          safeAudit({
            actorUserId: req.user.id,
            actorRole: req.user.role,
            eventType: "action_items.bulk_sync",
            status: "failed",
            entityType: "meeting",
            entityId: meetingIds.length === 1 ? meetingIds[0] : null,
            summary: "Action item sync failed due to invalid due date format.",
            metadata: {
              requestedCount: items.length,
              meetingIds,
            },
            requestMethod: req.method,
            requestPath: req.originalUrl,
            requestIp: requestIp(req),
          });
          return res.status(400).json({ error: "Invalid due date format" });
        }

        const meetingId = normalizeOptionalText(item?.meetingId);
        if (meetingId) syncedMeetingIds.add(meetingId);
        const status = normalizeText(item?.status) === "Done" ? "Done" : "Todo";
        const now = nowIso();
        const rawClientKey = normalizeActionClientKey(item?.clientKey);
        const clientKey =
          rawClientKey ||
          deriveActionClientKey({
            userId: req.user.id,
            meetingId,
            title,
            dueAt,
          });
        const itemId = makeId();
        const upsertResult = await client.query(
          `
            INSERT INTO sf_action_items (
              id,
              user_id,
              meeting_id,
              client_key,
              title,
              details,
              due_at,
              status,
              created_at,
              updated_at
            )
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
            ON CONFLICT (user_id, client_key)
            DO UPDATE
            SET
              meeting_id = EXCLUDED.meeting_id,
              title = EXCLUDED.title,
              details = EXCLUDED.details,
              due_at = EXCLUDED.due_at,
              status = EXCLUDED.status,
              updated_at = EXCLUDED.updated_at
            RETURNING id, (xmax = 0) AS inserted
          `,
          [
            itemId,
            req.user.id,
            meetingId,
            clientKey,
            title.slice(0, 240),
            details,
            dueAt,
            status,
            now,
            now,
          ]
        );
        if (!upsertResult.rows.length) continue;
        const synced = upsertResult.rows[0];
        syncedIds.push(synced.id);
        if (synced.inserted === true || synced.inserted === "t") {
          createdCount += 1;
        } else {
          updatedCount += 1;
        }
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      safeAudit({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        eventType: "action_items.bulk_sync",
        status: "failed",
        entityType: "meeting",
        entityId: meetingIds.length === 1 ? meetingIds[0] : null,
        summary: "Action item sync failed due to server error.",
        metadata: {
          requestedCount: items.length,
          meetingIds,
          error: error?.message || "unknown_error",
        },
        requestMethod: req.method,
        requestPath: req.originalUrl,
        requestIp: requestIp(req),
      });
      throw error;
    } finally {
      client.release();
    }

    if (!syncedIds.length) {
      safeAudit({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        eventType: "action_items.bulk_sync",
        status: "failed",
        entityType: "meeting",
        entityId: meetingIds.length === 1 ? meetingIds[0] : null,
        summary: "Action item sync skipped because no valid items remained.",
        metadata: {
          requestedCount: items.length,
          skippedCount: items.length,
          meetingIds,
        },
        requestMethod: req.method,
        requestPath: req.originalUrl,
        requestIp: requestIp(req),
      });
      return res.status(400).json({ error: "No valid items to create" });
    }

    const rows = await fetchActionItemsByUser(req.user.id);
    const created = rows.filter((entry) => syncedIds.includes(entry.id));
    skippedCount += Math.max(0, items.length - createdCount - updatedCount - skippedCount);

    safeAudit({
      actorUserId: req.user.id,
      actorRole: req.user.role,
      eventType: "action_items.bulk_sync",
      status: "success",
      entityType: syncedMeetingIds.size === 1 ? "meeting" : "action_items",
      entityId:
        syncedMeetingIds.size === 1 ? Array.from(syncedMeetingIds.values())[0] : null,
      summary: `Action item sync completed (${createdCount} created, ${updatedCount} updated, ${skippedCount} skipped).`,
      metadata: {
        requestedCount: items.length,
        syncedCount: created.length,
        createdCount,
        updatedCount,
        skippedCount,
        meetingIds: Array.from(syncedMeetingIds.values()),
      },
      requestMethod: req.method,
      requestPath: req.originalUrl,
      requestIp: requestIp(req),
    });

    return res.status(201).json(created.map(mapActionItem));
  })
);

app.put(
  "/action-items/:id",
  auth,
  requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const item = await fetchActionItemById(req.params.id);
    if (!item) return res.status(404).json({ error: "Action item not found" });
    if (item.user_id !== req.user.id) {
      return res.status(403).json({ error: "Action item is outside your scope" });
    }

    const has = (key) => Object.prototype.hasOwnProperty.call(req.body, key);
    const title = has("title") ? normalizeText(req.body.title) : item.title;
    if (!title) return res.status(400).json({ error: "Title is required" });
    if (title.length > 240) {
      return res
        .status(400)
        .json({ error: "Title must be 240 characters or less" });
    }

    const details = has("details")
      ? normalizeOptionalText(req.body.details)
      : item.details;

    const dueAt = has("dueAt") ? parseOptionalDeadline(req.body.dueAt) : item.due_at;
    if (dueAt === "invalid") {
      return res.status(400).json({ error: "Invalid due date format" });
    }

    let meetingId = has("meetingId")
      ? normalizeOptionalText(req.body.meetingId)
      : item.meeting_id;
    if (meetingId) {
      const allowed = await isMeetingParticipant(meetingId, req.user.id);
      if (!allowed) {
        return res.status(403).json({ error: "Meeting is outside your scope" });
      }
    }

    const status = has("status")
      ? normalizeText(req.body.status) === "Done"
        ? "Done"
        : "Todo"
      : item.status;

    await pool.query(
      `
        UPDATE sf_action_items
        SET
          title = $1,
          details = $2,
          due_at = $3,
          status = $4,
          meeting_id = $5,
          updated_at = $6
        WHERE id = $7
      `,
      [title, details, dueAt, status, meetingId, nowIso(), item.id]
    );

    const updated = await fetchActionItemById(item.id);
    return res.json(mapActionItem(updated));
  })
);

app.get(
  "/notifications",
  auth,
  requireRole([ROLE.STUDENT, ROLE.PARENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const requestedLimit = Number(req.query.limit);
    const limit = Number.isFinite(requestedLimit)
      ? Math.max(1, Math.min(300, Math.round(requestedLimit)))
      : 100;
    const onlyUnread =
      normalizeText(req.query.onlyUnread).toLowerCase() === "true" ||
      normalizeText(req.query.onlyUnread) === "1";

    const params = [req.user.id];
    const clauses = ["n.user_id = $1"];
    if (onlyUnread) clauses.push("n.is_read = FALSE");
    params.push(limit);

    const result = await pool.query(
      `
        SELECT
          n.*,
          actor.name AS actor_name
        FROM sf_notifications n
        LEFT JOIN sf_users actor ON actor.id = n.actor_user_id
        WHERE ${clauses.join(" AND ")}
        ORDER BY n.created_at DESC
        LIMIT $2
      `,
      params
    );

    const unread = await pool.query(
      `
        SELECT COUNT(*)::int AS unread_count
        FROM sf_notifications
        WHERE user_id = $1
          AND is_read = FALSE
      `,
      [req.user.id]
    );

    return res.json({
      unreadCount: Number(unread.rows[0]?.unread_count || 0),
      notifications: result.rows.map(mapNotification),
    });
  })
);

app.post(
  "/notifications/read-all",
  auth,
  requireRole([ROLE.STUDENT, ROLE.PARENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    await pool.query(
      `
        UPDATE sf_notifications
        SET
          is_read = TRUE,
          read_at = COALESCE(read_at, $1)
        WHERE user_id = $2
          AND is_read = FALSE
      `,
      [nowIso(), req.user.id]
    );
    return res.json({ ok: true });
  })
);

app.post(
  "/notifications/:id/read",
  auth,
  requireRole([ROLE.STUDENT, ROLE.PARENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const id = normalizeText(req.params.id);
    if (!id) return res.status(400).json({ error: "Notification id is required" });

    const result = await pool.query(
      `
        UPDATE sf_notifications
        SET
          is_read = TRUE,
          read_at = COALESCE(read_at, $1)
        WHERE id = $2
          AND user_id = $3
        RETURNING *
      `,
      [nowIso(), id, req.user.id]
    );
    if (!result.rows[0]) return res.status(404).json({ error: "Notification not found" });
    return res.json({ ok: true, notification: mapNotification(result.rows[0]) });
  })
);

app.get(
  "/audit/events",
  auth,
  requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const params = [];
    const clauses = ["1=1"];
    const requestedLimit = Number(req.query.limit);
    const limit = Number.isFinite(requestedLimit)
      ? Math.max(10, Math.min(500, Math.round(requestedLimit)))
      : 120;

    if (req.user.role === ROLE.STUDENT) {
      params.push(req.user.id);
      clauses.push(`e.actor_user_id = $${params.length}`);
    } else if (req.user.role === ROLE.SCHOOL) {
      if (!req.user.school_id) return res.json([]);
      params.push(req.user.school_id);
      clauses.push(`actor.school_id = $${params.length}`);
    } else if (req.user.role === ROLE.STATE) {
      if (!req.user.state_name) return res.json([]);
      params.push(req.user.state_name.toLowerCase());
      clauses.push(
        `LOWER(COALESCE(actor.state_name, actor_school.state_name, '')) = $${params.length}`
      );
    }

    const eventType = normalizeOptionalText(req.query.eventType);
    if (eventType) {
      params.push(eventType);
      clauses.push(`e.event_type = $${params.length}`);
    }

    const status = normalizeOptionalText(req.query.status);
    if (status) {
      params.push(status);
      clauses.push(`e.status = $${params.length}`);
    }

    params.push(limit);
    const result = await pool.query(
      `
        SELECT
          e.*,
          actor.name AS actor_name,
          actor.role AS actor_role_live
        FROM sf_audit_events e
        LEFT JOIN sf_users actor ON actor.id = e.actor_user_id
        LEFT JOIN sf_schools actor_school ON actor_school.id = actor.school_id
        WHERE ${clauses.join(" AND ")}
        ORDER BY e.created_at DESC
        LIMIT $${params.length}
      `,
      params
    );

    return res.json(
      result.rows.map((row) => ({
        id: row.id,
        actorUserId: row.actor_user_id || null,
        actorName: row.actor_name || null,
        actorRole: row.actor_role || row.actor_role_live || null,
        eventType: row.event_type,
        status: row.status,
        entityType: row.entity_type || null,
        entityId: row.entity_id || null,
        summary: row.summary || "",
        metadata:
          row.metadata && typeof row.metadata === "object" ? row.metadata : null,
        requestMethod: row.request_method || null,
        requestPath: row.request_path || null,
        requestIp: row.request_ip || null,
        createdAt: row.created_at,
      }))
    );
  })
);

app.get(
  "/tasks",
  auth,
  asyncRoute(async (req, res) => {
    const students = await listScopedStudents(req.user, {
      studentId: req.query.studentId,
      schoolId: req.query.schoolId,
      lga: req.query.lga,
      state: req.query.state,
    });

    const studentIds = students.map((student) => student.id);
    const taskRows = await fetchTasksByStudentIds(studentIds, {
      status: req.query.status,
    });

    res.json(taskRows.map(mapTask));
  })
);

app.post(
  "/tasks",
  auth,
  asyncRoute(async (req, res) => {
    if (req.user.role === ROLE.PARENT) {
      return res.status(403).json({ error: "Parent accounts are read-only for tasks" });
    }

    const title = normalizeText(req.body.title);
    if (!title) return res.status(400).json({ error: "Title is required" });

    const status = canonicalStatus(normalizeStatus(req.body.status, STATUS.TODO));
    const description = normalizeOptionalText(req.body.description);
    const category = normalizeCategory(req.body.category, "Assignment");
    const priority = normalizePriority(req.body.priority, "Medium");
    const learningSummary = normalizeOptionalText(req.body.learningSummary);
    const reminderOffsets = normalizeReminderOffsets(req.body.reminderOffsets);
    const deadline = parseOptionalDeadline(req.body.deadline);

    if (deadline === "invalid") {
      return res.status(400).json({ error: "Invalid deadline format" });
    }

    if (!isAllowedCreateStatus(status)) {
      return res.status(400).json({
        error: "New tasks can only start as Todo, In Progress, or Submitted",
      });
    }

    if (isSubmittedStatus(status) && !learningSummary) {
      return res
        .status(400)
        .json({ error: "Learning Summary is required for Submitted tasks" });
    }

    const progress = normalizeProgress(req.body.progress, status, 0);

    let targetIds = [];
    if (req.user.role === ROLE.STUDENT) {
      targetIds = [req.user.id];
    } else {
      const fromArray = Array.isArray(req.body.studentIds)
        ? req.body.studentIds
        : [];
      const single = normalizeOptionalText(req.body.studentId);
      targetIds = [...fromArray];
      if (single) targetIds.push(single);
    }

    targetIds = Array.from(
      new Set(
        targetIds
          .map((id) => normalizeText(id))
          .filter((id) => id.length > 0)
      )
    );

    if (!targetIds.length) {
      return res
        .status(400)
        .json({ error: "Please provide at least one student" });
    }

    const accessibleIds = await filterAccessibleStudentIds(req.user, targetIds);
    if (accessibleIds.length !== targetIds.length) {
      return res
        .status(403)
        .json({ error: "One or more selected students are outside your scope" });
    }

    const client = await pool.connect();
    const createdIds = [];

    try {
      await client.query("BEGIN");

      for (const studentId of accessibleIds) {
        const taskId = makeId();
        createdIds.push(taskId);

        await client.query(
          `
            INSERT INTO sf_tasks (
              id, student_id, created_by_user_id, title, description, category,
              priority, status, deadline, progress, learning_summary, grade,
              grade_feedback, graded_at, graded_by_user_id, reminder_offsets,
              source, created_at, updated_at
            )
            VALUES (
              $1,$2,$3,$4,$5,$6,
              $7,$8,$9,$10,$11,NULL,
              NULL,NULL,NULL,$12,$13,$14,$15
            )
          `,
          [
            taskId,
            studentId,
            req.user.id,
            title,
            description,
            category,
            priority,
            status,
            deadline,
            progress,
            learningSummary,
            reminderOffsets,
            req.user.role === ROLE.STUDENT ? "self" : "assigned",
            nowIso(),
            nowIso(),
          ]
        );
      }

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    const createdRows = await fetchTasksByStudentIds(accessibleIds);
    const created = createdRows
      .filter((row) => createdIds.includes(row.id))
      .map(mapTask);

    const notifyTargetIds = created
      .map((entry) => entry.studentId)
      .filter((id) => id && id !== req.user.id);
    if (notifyTargetIds.length) {
      safeNotify(notifyTargetIds, {
        actorUserId: req.user.id,
        type: "task_assigned",
        title: `New task: ${title.slice(0, 120)}`,
        body: `${req.user.name} assigned a task${deadline ? ` due ${deadline}` : ""}.`,
        entityType: "task",
        entityId: created[0]?.id || null,
      });
    }

    if (created.length === 1) return res.status(201).json(created[0]);
    return res.status(201).json(created);
  })
);

app.put(
  "/tasks/:id",
  auth,
  asyncRoute(async (req, res) => {
    if (req.user.role === ROLE.PARENT) {
      return res.status(403).json({ error: "Parent accounts are read-only for tasks" });
    }

    const task = await fetchTaskById(req.params.id);
    if (!task) return res.status(404).json({ error: "Task not found" });

    if (!canAccessTask(req.user, task)) {
      return res.status(403).json({ error: "Task is outside your scope" });
    }

    if (req.user.role === ROLE.STUDENT && task.student_id !== req.user.id) {
      return res.status(403).json({ error: "Task is outside your scope" });
    }

    const currentStatus = canonicalStatus(task.status);
    if (currentStatus === STATUS.GRADED) {
      return res.status(409).json({
        error: "Graded tasks are locked. Use the grade endpoint to re-grade.",
      });
    }

    const hasTitle = Object.prototype.hasOwnProperty.call(req.body, "title");
    const hasDeadline = Object.prototype.hasOwnProperty.call(
      req.body,
      "deadline"
    );
    const hasLearningSummary = Object.prototype.hasOwnProperty.call(
      req.body,
      "learningSummary"
    );
    const hasReminders = Object.prototype.hasOwnProperty.call(
      req.body,
      "reminderOffsets"
    );

    const title = hasTitle ? normalizeText(req.body.title) : task.title;
    if (!title) return res.status(400).json({ error: "Title is required" });

    const status = canonicalStatus(normalizeStatus(req.body.status, task.status));
    if (!canTransitionStatus(req.user.role, currentStatus, status)) {
      return res.status(400).json({
        error: `Invalid status transition from ${currentStatus} to ${status}`,
      });
    }

    const description = Object.prototype.hasOwnProperty.call(
      req.body,
      "description"
    )
      ? normalizeOptionalText(req.body.description)
      : task.description;
    const category = Object.prototype.hasOwnProperty.call(req.body, "category")
      ? normalizeCategory(req.body.category, task.category)
      : task.category;
    const priority = Object.prototype.hasOwnProperty.call(req.body, "priority")
      ? normalizePriority(req.body.priority, task.priority)
      : task.priority;

    const deadline = hasDeadline
      ? parseOptionalDeadline(req.body.deadline)
      : task.deadline;
    if (deadline === "invalid") {
      return res.status(400).json({ error: "Invalid deadline format" });
    }

    const learningSummary = hasLearningSummary
      ? normalizeOptionalText(req.body.learningSummary)
      : task.learning_summary;

    if (isSubmittedStatus(status) && !learningSummary) {
      return res
        .status(400)
        .json({ error: "Learning Summary is required for Submitted tasks" });
    }

    const progress = normalizeProgress(
      req.body.progress,
      status,
      Number(task.progress) || 0
    );
    const reminderOffsets = hasReminders
      ? normalizeReminderOffsets(req.body.reminderOffsets)
      : normalizeReminderOffsets(task.reminder_offsets);

    const updateResult = await pool.query(
      `
        UPDATE sf_tasks
        SET
          title = $1,
          description = $2,
          category = $3,
          priority = $4,
          status = $5,
          deadline = $6,
          progress = $7,
          learning_summary = $8,
          reminder_offsets = $9,
          updated_at = $10
        WHERE id = $11
        RETURNING *
      `,
      [
        title,
        description,
        category,
        priority,
        status,
        deadline,
        progress,
        learningSummary,
        reminderOffsets,
        nowIso(),
        task.id,
      ]
    );

    const updatedTask = await fetchTaskById(updateResult.rows[0].id);
    const mappedTask = mapTask(updatedTask);

    const notifyUserIds = [];
    if (req.user.id === mappedTask.studentId && mappedTask.createdByUserId) {
      if (mappedTask.createdByUserId !== req.user.id) {
        notifyUserIds.push(mappedTask.createdByUserId);
      }
    } else if (mappedTask.studentId && mappedTask.studentId !== req.user.id) {
      notifyUserIds.push(mappedTask.studentId);
    }

    if (notifyUserIds.length) {
      safeNotify(notifyUserIds, {
        actorUserId: req.user.id,
        type: "task_updated",
        title: `Task updated: ${mappedTask.title.slice(0, 120)}`,
        body: `${req.user.name} updated status to ${mappedTask.status}.`,
        entityType: "task",
        entityId: mappedTask.id,
      });
    }
    return res.json(mappedTask);
  })
);

app.delete(
  "/tasks/:id",
  auth,
  asyncRoute(async (req, res) => {
    if (req.user.role === ROLE.PARENT) {
      return res.status(403).json({ error: "Parent accounts are read-only for tasks" });
    }

    const task = await fetchTaskById(req.params.id);
    if (!task) return res.status(404).json({ error: "Task not found" });

    if (!canAccessTask(req.user, task)) {
      return res.status(403).json({ error: "Task is outside your scope" });
    }

    if (req.user.role === ROLE.STUDENT && task.student_id !== req.user.id) {
      return res.status(403).json({ error: "Task is outside your scope" });
    }

    await pool.query("DELETE FROM sf_tasks WHERE id = $1", [task.id]);
    return res.json({ ok: true });
  })
);

app.post(
  "/tasks/:id/grade",
  auth,
  requireRole([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const task = await fetchTaskById(req.params.id);
    if (!task) return res.status(404).json({ error: "Task not found" });

    if (!canAccessTask(req.user, task)) {
      return res.status(403).json({ error: "Task is outside your scope" });
    }

    const grade = normalizeText(req.body.grade).toUpperCase();
    const gradeFeedback = normalizeOptionalText(req.body.gradeFeedback);

    if (!GRADE_SCORE_MAP[grade]) {
      return res.status(400).json({ error: "Invalid grade value" });
    }

    const currentStatus = canonicalStatus(task.status);
    if (currentStatus !== STATUS.SUBMITTED && currentStatus !== STATUS.GRADED) {
      return res.status(400).json({
        error: "Only submitted tasks can be graded",
      });
    }

    try {
      await pool.query(
        `
          UPDATE sf_tasks
          SET
            grade = $1,
            grade_feedback = $2,
            graded_at = $3,
            graded_by_user_id = $4,
            status = 'Done',
            progress = 100,
            updated_at = $5
          WHERE id = $6
        `,
        [grade, gradeFeedback, nowIso(), req.user.id, nowIso(), task.id]
      );
    } catch (error) {
      if (error && error.code === '23514') {
        return res.status(500).json({
          error:
            'Task status schema is out of sync. Restart backend so migrations can run, then try grading again.',
        });
      }
      throw error;
    }

    const gradedTask = await fetchTaskById(task.id);
    const mappedTask = mapTask(gradedTask);
    if (mappedTask.studentId && mappedTask.studentId !== req.user.id) {
      safeNotify([mappedTask.studentId], {
        actorUserId: req.user.id,
        type: "task_graded",
        title: `Task graded: ${mappedTask.title.slice(0, 120)}`,
        body: `Grade: ${mappedTask.grade || grade}${gradeFeedback ? ` | ${gradeFeedback.slice(0, 140)}` : ""}`,
        entityType: "task",
        entityId: mappedTask.id,
      });
    }
    safeAudit({
      actorUserId: req.user.id,
      actorRole: req.user.role,
      eventType: "task.graded",
      status: "success",
      entityType: "task",
      entityId: mappedTask.id,
      summary: `Task graded as ${mappedTask.grade || grade}.`,
      requestMethod: req.method,
      requestPath: req.originalUrl || req.path,
      requestIp: requestIp(req),
      metadata: {
        studentId: mappedTask.studentId,
      },
    });
    return res.json(mappedTask);
  })
);

app.get(
  "/analytics/overview",
  auth,
  requireRole([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const scopedStudents = await listScopedStudents(req.user, {
      schoolId: req.query.schoolId,
      lga: req.query.lga,
      state: req.query.state,
    });
    const studentIds = scopedStudents.map((student) => student.id);
    const tasks = await fetchTasksByStudentIds(studentIds);
    const schools = await listScopedSchools(req.user, {
      lga: req.query.lga,
      state: req.query.state,
    });

    let submittedCount = 0;
    let gradedCount = 0;
    let progressSum = 0;
    let effectiveSum = 0;

    for (const task of tasks) {
      if (task.status === "Submitted") submittedCount += 1;
      if (task.grade) gradedCount += 1;
      progressSum += Number(task.progress) || 0;
      effectiveSum += computeEffectiveProgress(task.progress, task.grade);
    }

    const schoolsByLgaMap = {};
    for (const school of schools) {
      const key = school.lga_name || "Unspecified";
      if (!schoolsByLgaMap[key]) {
        schoolsByLgaMap[key] = {
          lgaName: key,
          schoolsCount: 0,
          studentsCount: 0,
          tasksCount: 0,
        };
      }
      schoolsByLgaMap[key].schoolsCount += 1;
      schoolsByLgaMap[key].studentsCount += Number(school.student_count) || 0;
      schoolsByLgaMap[key].tasksCount += Number(school.task_count) || 0;
    }

    const tasksCount = tasks.length;

    res.json({
      role: req.user.role,
      scopeState: req.user.state_name || null,
      studentsCount: scopedStudents.length,
      schoolsCount: schools.length,
      tasksCount,
      submittedCount,
      gradedCount,
      avgProgress: tasksCount ? Math.round(progressSum / tasksCount) : 0,
      avgEffectiveProgress: tasksCount
        ? Math.round(effectiveSum / tasksCount)
        : 0,
      schoolsByLga: Object.values(schoolsByLgaMap).sort((a, b) =>
        a.lgaName.localeCompare(b.lgaName)
      ),
    });
  })
);

app.get(
  "/analytics/scorecard",
  auth,
  requireRole([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const requestedDays = Number(req.query.days);
    const windowDays = Number.isFinite(requestedDays)
      ? Math.max(7, Math.min(365, Math.round(requestedDays)))
      : 30;
    const windowStart = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000).toISOString();

    const scopedSchools = await listScopedSchools(req.user, {});
    const scopedSchoolIds = scopedSchools.map((row) => row.id);
    const requireSchoolScope = req.user.role !== ROLE.FEDERAL;
    if (requireSchoolScope && !scopedSchoolIds.length) {
      return res.json({
        windowDays,
        schoolCount: 0,
        feeMetrics: {
          invoicesIssued: 0,
          invoicesPaid: 0,
          paidRate: 0,
          issuedAmountNaira: 0,
          paidAmountNaira: 0,
        },
        marketMetrics: {
          ordersTotal: 0,
          ordersCompleted: 0,
          completionRate: 0,
          grossVolumeNaira: 0,
          platformRevenueNaira: 0,
          sellerNetNaira: 0,
        },
        disputeMetrics: {
          openDisputes: 0,
          totalDisputes: 0,
        },
      });
    }

    const feeParams = [windowStart];
    const feeClauses = ["i.created_at >= $1"];
    if (requireSchoolScope) {
      feeParams.push(scopedSchoolIds);
      feeClauses.push(`i.school_id = ANY($${feeParams.length}::uuid[])`);
    }
    const feeResult = await pool.query(
      `
        SELECT
          COUNT(*)::int AS invoices_issued,
          SUM(CASE WHEN i.status = 'Paid' THEN 1 ELSE 0 END)::int AS invoices_paid,
          COALESCE(SUM(i.amount_kobo), 0)::bigint AS issued_amount_kobo,
          COALESCE(SUM(CASE WHEN i.status = 'Paid' THEN i.amount_kobo ELSE 0 END), 0)::bigint AS paid_amount_kobo
        FROM sf_fee_invoices i
        WHERE ${feeClauses.join(" AND ")}
      `,
      feeParams
    );

    const marketParams = [windowStart];
    const marketClauses = ["o.created_at >= $1"];
    if (requireSchoolScope) {
      marketParams.push(scopedSchoolIds);
      marketClauses.push(
        `(seller.school_id = ANY($${marketParams.length}::uuid[]) OR buyer.school_id = ANY($${marketParams.length}::uuid[]))`
      );
    }
    const marketResult = await pool.query(
      `
        SELECT
          COUNT(*)::int AS orders_total,
          SUM(CASE WHEN o.status = 'Completed' THEN 1 ELSE 0 END)::int AS orders_completed,
          COALESCE(SUM(o.total_amount_kobo), 0)::bigint AS gross_volume_kobo,
          COALESCE(SUM(o.platform_fee_kobo), 0)::bigint AS platform_fee_kobo,
          COALESCE(SUM(o.seller_net_kobo), 0)::bigint AS seller_net_kobo
        FROM sf_market_orders o
        JOIN sf_users seller ON seller.id = o.seller_user_id
        JOIN sf_users buyer ON buyer.id = o.buyer_user_id
        WHERE ${marketClauses.join(" AND ")}
      `,
      marketParams
    );

    const disputeParams = [windowStart];
    const disputeClauses = ["d.created_at >= $1"];
    if (requireSchoolScope) {
      disputeParams.push(scopedSchoolIds);
      disputeClauses.push(`seller.school_id = ANY($${disputeParams.length}::uuid[])`);
    }
    const disputeResult = await pool.query(
      `
        SELECT
          COUNT(*)::int AS total_disputes,
          SUM(CASE WHEN d.status = 'Open' THEN 1 ELSE 0 END)::int AS open_disputes
        FROM sf_market_disputes d
        JOIN sf_market_orders o ON o.id = d.order_id
        JOIN sf_users seller ON seller.id = o.seller_user_id
        WHERE ${disputeClauses.join(" AND ")}
      `,
      disputeParams
    );

    const fees = feeResult.rows[0] || {};
    const market = marketResult.rows[0] || {};
    const disputes = disputeResult.rows[0] || {};

    const invoicesIssued = Number(fees.invoices_issued || 0);
    const invoicesPaid = Number(fees.invoices_paid || 0);
    const ordersTotal = Number(market.orders_total || 0);
    const ordersCompleted = Number(market.orders_completed || 0);

    return res.json({
      windowDays,
      schoolCount: scopedSchools.length,
      feeMetrics: {
        invoicesIssued,
        invoicesPaid,
        paidRate: invoicesIssued
          ? Math.round((invoicesPaid / invoicesIssued) * 100)
          : 0,
        issuedAmountNaira: Number(fees.issued_amount_kobo || 0) / 100,
        paidAmountNaira: Number(fees.paid_amount_kobo || 0) / 100,
      },
      marketMetrics: {
        ordersTotal,
        ordersCompleted,
        completionRate: ordersTotal
          ? Math.round((ordersCompleted / ordersTotal) * 100)
          : 0,
        grossVolumeNaira: Number(market.gross_volume_kobo || 0) / 100,
        platformRevenueNaira: Number(market.platform_fee_kobo || 0) / 100,
        sellerNetNaira: Number(market.seller_net_kobo || 0) / 100,
      },
      disputeMetrics: {
        openDisputes: Number(disputes.open_disputes || 0),
        totalDisputes: Number(disputes.total_disputes || 0),
      },
    });
  })
);

app.get(
  "/analytics/intelligence",
  auth,
  requireRole([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const requestedDays = Number(req.query.days);
    const windowDays = Number.isFinite(requestedDays)
      ? Math.max(7, Math.min(365, Math.round(requestedDays)))
      : 30;
    const now = Date.now();
    const windowMs = windowDays * 24 * 60 * 60 * 1000;
    const currentStart = now - windowMs;
    const previousStart = now - windowMs * 2;

    const scopedStudents = await listScopedStudents(req.user, {
      schoolId: req.query.schoolId,
      lga: req.query.lga,
      state: req.query.state,
    });
    const studentIds = scopedStudents.map((student) => student.id);
    const tasks = await fetchTasksByStudentIds(studentIds);

    const updatedAt = (task) =>
      new Date(task.updated_at || task.created_at || 0).getTime() || 0;
    const currentTasks = tasks.filter((task) => updatedAt(task) >= currentStart);
    const previousTasks = tasks.filter(
      (task) => updatedAt(task) >= previousStart && updatedAt(task) < currentStart
    );

    const isOverdue = (task) =>
      !!task.deadline &&
      new Date(task.deadline).getTime() < now &&
      !["Done", "Graded"].includes(task.status);
    const isSubmitted = (task) =>
      ["Submitted", "Graded", "Done"].includes(task.status);
    const isAwaitingReview = (task) => task.status === "Submitted";

    const summarize = (rows) => {
      const total = rows.length;
      const overdue = rows.filter(isOverdue).length;
      const backlog = rows.filter(isAwaitingReview).length;
      const submitted = rows.filter(isSubmitted).length;
      const progressSum = rows.reduce(
        (sum, task) =>
          sum + computeEffectiveProgress(task.progress, task.grade),
        0
      );
      return {
        total,
        overdue,
        backlog,
        submitted,
        submissionRate: total ? Math.round((submitted / total) * 100) : 0,
        avgProgress: total ? Math.round(progressSum / total) : 0,
      };
    };

    const current = summarize(currentTasks);
    const previous = summarize(previousTasks);

    const trend = (id, label, currentValue, previousValue, unit, higherIsBetter) => {
      const deltaValue = currentValue - previousValue;
      let tone = "stable";
      if (deltaValue !== 0) {
        tone = (deltaValue > 0) === higherIsBetter ? "improving" : "worsening";
      }
      return { id, label, currentValue, previousValue, deltaValue, unit, tone };
    };

    const trends = [
      trend(
        "effective-progress",
        "Avg effective progress",
        current.avgProgress,
        previous.avgProgress,
        "%",
        true
      ),
      trend(
        "submission-rate",
        "Submission rate",
        current.submissionRate,
        previous.submissionRate,
        "%",
        true
      ),
      trend(
        "overdue",
        "Overdue tasks",
        current.overdue,
        previous.overdue,
        "tasks",
        false
      ),
      trend(
        "review-backlog",
        "Awaiting review",
        current.backlog,
        previous.backlog,
        "tasks",
        false
      ),
    ];

    const alerts = [];
    if (current.overdue > 0) {
      alerts.push({
        id: "alert-overdue",
        severity: current.overdue >= 5 ? "critical" : "elevated",
        signal: "Deadline pressure",
        title: `${current.overdue} overdue task${current.overdue === 1 ? "" : "s"} in scope`,
        summary:
          "Tasks past their deadline without a final grade are reducing the reliability of the current progress picture.",
        recommendation:
          "Review the overdue list with the responsible students and agree a recovery deadline this week.",
      });
    }
    if (current.backlog > 0) {
      alerts.push({
        id: "alert-review-backlog",
        severity: current.backlog >= 10 ? "elevated" : "watch",
        signal: "Review backlog",
        title: `${current.backlog} submission${current.backlog === 1 ? "" : "s"} awaiting review`,
        summary:
          "Submitted work is waiting for feedback, which delays the grade-weighted progress signal.",
        recommendation:
          "Clear the oldest submissions first and add feedback so students can act on it.",
      });
    }
    if (current.total > 0 && current.avgProgress < 50) {
      alerts.push({
        id: "alert-low-progress",
        severity: "elevated",
        signal: "Progress risk",
        title: "Average effective progress is below 50%",
        summary:
          "The current scope is trending behind the expected pace for this window.",
        recommendation:
          "Pick the lowest-progress students from the intervention queue and assign a short, measurable recovery task.",
      });
    }
    if (current.total === 0 && scopedStudents.length > 0) {
      alerts.push({
        id: "alert-no-activity",
        severity: "watch",
        signal: "No recent activity",
        title: "No task activity recorded in this window",
        summary:
          "Students are in scope but no task updates were captured during the selected window.",
        recommendation:
          "Confirm that tasks are being created or updated, then refresh the dashboard.",
      });
    }

    const studentById = new Map(
      scopedStudents.map((student) => [student.id, student])
    );
    const groupKey = (task) => {
      if (req.user.role === ROLE.SCHOOL) return task.student_id;
      const student = studentById.get(task.student_id);
      return student?.school_id || `state:${student?.state_name || "unknown"}`;
    };
    const groups = new Map();
    for (const task of tasks) {
      const key = groupKey(task);
      if (!key) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(task);
    }

    const interventionQueue = [];
    for (const [key, rows] of groups) {
      const stats = summarize(rows);
      const firstTask = rows[0];
      const student = studentById.get(firstTask.student_id);
      const isStudentScope = req.user.role === ROLE.SCHOOL;
      const label = isStudentScope
        ? student?.name || "Student"
        : student?.school_name || student?.state_name || "School group";
      const distinctStudents = new Set(rows.map((task) => task.student_id)).size;
      const riskScore = Math.min(
        100,
        Math.round(
          stats.overdue * 25 +
            stats.backlog * 15 +
            Math.max(0, 60 - stats.avgProgress) * 0.6 +
            (stats.total ? 0 : 20)
        )
      );
      const riskLevel =
        riskScore >= 70
          ? "critical"
          : riskScore >= 45
            ? "elevated"
            : riskScore >= 25
              ? "watch"
              : "healthy";
      if (riskLevel === "healthy") continue;

      const recommendation =
        stats.overdue > 0
          ? "Resolve overdue work and confirm a recovery plan."
          : stats.backlog > 0
            ? "Review submitted work so students receive feedback."
            : "Agree one measurable improvement task for this window.";

      interventionQueue.push({
        id: `queue-${key}`,
        label,
        scopeType: isStudentScope ? "student" : "school",
        schoolName: student?.school_name || null,
        lgaName: student?.lga_name || null,
        stateName: student?.state_name || null,
        studentCount: isStudentScope ? 1 : distinctStudents,
        taskCount: stats.total,
        overdueCount: stats.overdue,
        submittedBacklogCount: stats.backlog,
        avgEffectiveProgress: stats.avgProgress,
        riskScore,
        riskLevel,
        recommendation,
      });
    }
    interventionQueue.sort((a, b) => b.riskScore - a.riskScore);

    return res.json({
      windowDays,
      generatedAt: new Date().toISOString(),
      trends,
      alerts,
      interventionQueue: interventionQueue.slice(0, 12),
    });
  })
);

registerCommerceFeedRoutes({
  app,
  pool,
  auth,
  asyncRoute,
  requireRole,
  ROLE,
  notifyUsers: safeNotify,
  auditEvent: safeAudit,
});

registerParentRoutes({
  app,
  pool,
  auth,
  asyncRoute,
  requireRole,
  ROLE,
  STATUS,
  nowIso,
  makeId,
  makeParentLinkCode,
  normalizeText,
  normalizeOptionalText,
  normalizeEmail,
  mapUser,
  computeAgeFromDob,
  isUnder18Dob,
  canonicalStatus,
  computeEffectiveProgress,
  fetchTasksByStudentIds,
  canAccessStudent,
  safeNotify,
  safeAudit,
  requestIp,
});

registerAdminRoutes({
  app,
  pool,
  auth,
  requireRole,
  ROLE,
  asyncRoute,
  normalizeText,
  normalizeOptionalText,
  makeId,
  nowIso,
  requestIp,
  safeAudit,
  hashResetToken,
  RESET_PASSWORD_TOKEN_TTL_MINUTES,
  APP_BASE_URL,
});

app.use((err, req, res, _next) => {
  if (
    err &&
    typeof err.message === "string" &&
    err.message.startsWith("CORS blocked")
  ) {
    return res.status(403).json({ error: err.message });
  }

  console.error("Unhandled server error:", err);
  return res.status(500).json({ error: "Internal server error" });
});

async function bootstrapFirstAdmin() {
  const adminEmail = normalizeEmail(process.env.ADMIN_EMAIL);
  const adminPassword = normalizeText(process.env.ADMIN_PASSWORD);
  if (!adminEmail || !adminPassword) return;

  const existing = await pool.query(
    "SELECT * FROM sf_users WHERE email = $1 LIMIT 1",
    [adminEmail]
  );

  if (existing.rows.length) {
    const user = existing.rows[0];
    if (user.role !== ROLE.ADMIN) {
      await pool.query(
        "UPDATE sf_users SET role = $1, updated_at = $2 WHERE id = $3",
        [ROLE.ADMIN, nowIso(), user.id]
      );
      console.log(`[admin] Promoted ${adminEmail} to admin role`);
    }
    // If password differs, update it so the env password always works.
    const passwordMatches = await verifyPassword(adminPassword, user.password_hash);
    if (!passwordMatches) {
      const newHash = await hashPassword(adminPassword);
      await pool.query(
        "UPDATE sf_users SET password_hash = $1, updated_at = $2 WHERE id = $3",
        [newHash, nowIso(), user.id]
      );
      console.log(`[admin] Updated password for ${adminEmail}`);
    }
    return;
  }

  const userId = makeId();
  const passwordHash = await hashPassword(adminPassword);
  await pool.query(
    `
      INSERT INTO sf_users (
        id, name, email, password_hash, role, status, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    `,
    [
      userId,
      "Platform Administrator",
      adminEmail,
      passwordHash,
      ROLE.ADMIN,
      "active",
      nowIso(),
      nowIso(),
    ]
  );
  console.log(`[admin] Created first admin account: ${adminEmail}`);
}

async function start() {
  await bootstrapSchema();
  await bootstrapCommerceFeedSchema(pool);
  await bootstrapFirstAdmin();
  const port = Number(process.env.PORT) || 4000;
  app.listen(port, () => {
    console.log(`StudyFlow backend running on http://localhost:${port}`);
  });
}

start().catch((error) => {
  console.error("Failed to start backend:", error);
  process.exit(1);
});
