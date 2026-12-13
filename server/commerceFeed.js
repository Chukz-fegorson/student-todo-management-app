const crypto = require("crypto");
const { createIndexIfColumnsExist } = require("./schemaUtils");
const { generateFeeReceipt } = require("./receiptPdf");
const { formatFeeReminder, sendSms } = require("./sms");

// This file handles StudyFlow commerce + community side:
// fees, marketplace, credibility, orders, and feed posts.
const REPORT_WEIGHT_BY_ROLE = Object.freeze({
  school: 3,
  student: 2,
});

const FEED_REACTIONS = new Set(["like", "love", "insightful", "support"]);
const FEED_VISIBILITY_MODES = new Set([
  "everyone",
  "everyone_except",
  "only_share_with",
]);

const SYSTEM_SCHOOL_CATEGORIES = [
  "Textbooks",
  "Uniforms",
  "Stationery",
  "Laboratory Kits",
  "School Bags",
  "Sports Gear",
  "Digital Courses",
  "Exam Prep Bundles",
  "Art Supplies",
  "School Event Tickets",
];

const SYSTEM_STUDENT_CATEGORIES = [
  "Used Textbooks",
  "Past Questions",
  "Lecture Notes",
  "Laptops",
  "Tablets",
  "Phones",
  "Calculators",
  "Hostel Essentials",
  "Fashion",
  "Creative Services",
  "Tutoring Services",
  "Project Materials",
];

function nowIso() {
  return new Date().toISOString();
}

function makeId() {
  return crypto.randomUUID();
}

function normalizeText(value) {
  // Turn unknown values into safe trimmed text.
  return typeof value === "string" ? value.trim() : "";
}

function normalizeOptionalText(value) {
  const text = normalizeText(value);
  return text || null;
}

function normalizeBoolean(value, fallback = false) {
  if (value === true || value === false) return value;
  if (typeof value === "string") {
    const text = value.trim().toLowerCase();
    if (["1", "true", "yes", "on"].includes(text)) return true;
    if (["0", "false", "no", "off"].includes(text)) return false;
  }
  return fallback;
}

function normalizeNumber(value, fallback = 0) {
  const candidate = Number(value);
  return Number.isFinite(candidate) ? candidate : fallback;
}

function normalizeInt(value, fallback = 0, min = -Infinity, max = Infinity) {
  const candidate = Math.round(normalizeNumber(value, fallback));
  if (!Number.isFinite(candidate)) return fallback;
  return Math.max(min, Math.min(max, candidate));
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

function toKobo({ amountKobo, amountNaira }) {
  // Normalize currency into smallest unit so math stays accurate.
  if (amountKobo !== undefined && amountKobo !== null && amountKobo !== "") {
    const kobo = normalizeInt(amountKobo, 0, 0);
    return kobo > 0 ? kobo : 0;
  }
  if (amountNaira !== undefined && amountNaira !== null && amountNaira !== "") {
    const naira = normalizeNumber(amountNaira, 0);
    return Number.isFinite(naira) ? Math.max(0, Math.round(naira * 100)) : 0;
  }
  return 0;
}

function makeCode(length = 6) {
  const digits = "0123456789";
  let code = "";
  for (let idx = 0; idx < length; idx += 1) {
    code += digits[Math.floor(Math.random() * digits.length)];
  }
  return code;
}

function safeJsonParse(value, fallback) {
  if (!value) return fallback;
  if (typeof value === "object") return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function normalizeListingType(value, fallback = "student") {
  const listingType = normalizeText(value).toLowerCase();
  return listingType === "school" || listingType === "student"
    ? listingType
    : fallback;
}

function normalizeCondition(value) {
  const candidate = normalizeText(value).toLowerCase();
  return candidate === "used" ? "used" : "new";
}

function normalizeScopeType(value) {
  const scope = normalizeText(value).toLowerCase();
  if (scope === "federal" || scope === "state" || scope === "school") return scope;
  return null;
}

function normalizeReaction(value) {
  const reaction = normalizeText(value).toLowerCase();
  return FEED_REACTIONS.has(reaction) ? reaction : "like";
}

function normalizeFeedVisibilityMode(value) {
  const mode = normalizeText(value).toLowerCase();
  return FEED_VISIBILITY_MODES.has(mode) ? mode : "everyone";
}

function normalizeFeedSelectedUserIds(value, authorUserId = null, maxItems = 200) {
  const authorId = normalizeOptionalText(authorUserId);
  return normalizeIdArray(value)
    .filter((entry) => entry !== authorId)
    .slice(0, maxItems);
}

function normalizeMediaKind(value) {
  const kind = normalizeText(value).toLowerCase();
  if (kind === "video") return "video";
  return "image";
}

function normalizeMediaItems(value, maxItems = 8) {
  // Keep media payload predictable and size-limited.
  if (!Array.isArray(value)) return [];
  const normalized = [];
  for (const entry of value) {
    if (normalized.length >= maxItems) break;
    if (typeof entry === "string") {
      const url = normalizeOptionalText(entry);
      if (!url) continue;
      normalized.push({
        id: makeId(),
        kind: "image",
        url: url.slice(0, 200000),
        name: null,
        mimeType: null,
        size: null,
      });
      continue;
    }

    if (!entry || typeof entry !== "object") continue;
    const url = normalizeOptionalText(entry.url || entry.dataUrl || entry.src);
    if (!url) continue;
    normalized.push({
      id: normalizeOptionalText(entry.id) || makeId(),
      kind: normalizeMediaKind(entry.kind || entry.type),
      url: url.slice(0, 200000),
      name: normalizeOptionalText(entry.name),
      mimeType: normalizeOptionalText(entry.mimeType),
      size: Number.isFinite(Number(entry.size)) ? Number(entry.size) : null,
    });
  }
  return normalized;
}

function koboToNaira(kobo) {
  return Number.isFinite(Number(kobo)) ? Number(kobo) / 100 : 0;
}

function computeCredibilityScore(schoolWeight = 0, studentWeight = 0) {
  const schoolSignal = Math.max(0, 100 - Number(schoolWeight || 0) * 4);
  const studentSignal = Math.max(0, 100 - Number(studentWeight || 0) * 3);
  return Math.round((schoolSignal + studentSignal) / 2);
}

function normalizeState(value) {
  return normalizeOptionalText(value)?.toLowerCase() || null;
}

function sameState(a, b) {
  return normalizeState(a) && normalizeState(b)
    ? normalizeState(a) === normalizeState(b)
    : false;
}

function actorCanAccessSchool(actor, schoolRow) {
  if (!actor || !schoolRow) return false;
  if (actor.role === "federal") return true;
  if (actor.role === "state") return sameState(actor.state_name, schoolRow.state_name);
  if (actor.role === "school") {
    return actor.school_id && schoolRow.id && actor.school_id === schoolRow.id;
  }
  return false;
}

function actorCanAccessStudent(actor, studentRow) {
  if (!actor || !studentRow) return false;
  if (actor.role === "federal") return true;
  if (actor.role === "state") return sameState(actor.state_name, studentRow.state_name);
  if (actor.role === "school") {
    return actor.school_id && studentRow.school_id && actor.school_id === studentRow.school_id;
  }
  if (actor.role === "student") return actor.id === studentRow.id;
  return false;
}

function actorCanAccessUserScope(actor, userRow) {
  if (!actor || !userRow) return false;
  if (actor.role === "federal") return true;
  if (actor.role === "state") {
    return sameState(actor.state_name, userRow.state_name || userRow.school_state_name);
  }
  if (actor.role === "school") {
    return (
      actor.school_id &&
      userRow.school_id &&
      String(actor.school_id) === String(userRow.school_id)
    );
  }
  return actor.id === userRow.id;
}

function actorCanModerateListing(actor, listingRow) {
  if (!actor || !listingRow) return false;
  if (actor.role === "federal") return true;
  if (actor.role === "state") return sameState(actor.state_name, listingRow.state_name);
  if (actor.role === "school") {
    return (
      actor.school_id &&
      listingRow.school_id &&
      String(actor.school_id) === String(listingRow.school_id)
    );
  }
  return false;
}

function actorCanAccessFeedPost(actor, post) {
  // Feed visibility is timeline-first with per-post privacy controls.
  if (!actor || !post) return false;
  if (String(actor.id) === String(post.author_user_id || post.authorUserId)) return true;

  const mode = normalizeFeedVisibilityMode(
    post.visibility_mode || post.visibilityMode
  );
  const selectedIds = Array.isArray(
    post.visibility_selected_user_ids || post.visibilitySelectedUserIds
  )
    ? (post.visibility_selected_user_ids || post.visibilitySelectedUserIds).map(String)
    : [];

  if (mode === "everyone") return true;
  if (mode === "everyone_except") return !selectedIds.includes(String(actor.id));
  if (mode === "only_share_with") return selectedIds.includes(String(actor.id));
  return true;
}

async function fetchSchoolById(pool, schoolId) {
  const result = await pool.query(
    `
      SELECT id, name, state_name, lga_name
      FROM sf_schools
      WHERE id = $1
      LIMIT 1
    `,
    [schoolId]
  );
  return result.rows[0] || null;
}

async function fetchUserById(pool, userId) {
  const result = await pool.query(
    `
      SELECT
        u.id,
        u.name,
        u.email,
        u.role,
        u.school_id,
        u.state_name,
        u.lga_name,
        u.bank_name,
        u.bank_account_name,
        u.bank_account_number,
        u.is_identity_verified,
        s.name AS school_name,
        s.state_name AS school_state_name,
        s.lga_name AS school_lga_name
      FROM sf_users u
      LEFT JOIN sf_schools s ON s.id = u.school_id
      WHERE u.id = $1
      LIMIT 1
    `,
    [userId]
  );
  return result.rows[0] || null;
}

async function fetchProductById(pool, productId) {
  const result = await pool.query(
    `
      SELECT
        p.*,
        s.name AS school_name,
        seller.name AS seller_name,
        seller.email AS seller_email,
        seller.is_identity_verified AS seller_verified,
        seller.bank_name AS seller_bank_name,
        seller.bank_account_name AS seller_account_name,
        seller.bank_account_number AS seller_account_number,
        c.name AS category_name,
        c.listing_type AS category_listing_type
      FROM sf_market_products p
      LEFT JOIN sf_schools s ON s.id = p.school_id
      JOIN sf_users seller ON seller.id = p.seller_user_id
      LEFT JOIN sf_market_categories c ON c.id = p.category_id
      WHERE p.id = $1
      LIMIT 1
    `,
    [productId]
  );
  return result.rows[0] || null;
}

async function fetchInvoiceById(pool, invoiceId) {
  const result = await pool.query(
    `
      SELECT
        i.*,
        student.name AS student_name,
        student.school_id AS student_school_id,
        student.state_name AS student_state_name,
        school.name AS school_name,
        school.state_name AS school_state_name,
        school.lga_name AS school_lga_name
      FROM sf_fee_invoices i
      JOIN sf_users student ON student.id = i.student_id
      LEFT JOIN sf_schools school ON school.id = i.school_id
      WHERE i.id = $1
      LIMIT 1
    `,
    [invoiceId]
  );
  const row = result.rows[0] || null;
  if (!row) return null;
  const itemsByInvoiceId = await fetchInvoiceItemsByInvoiceIds(pool, [invoiceId]);
  return {
    ...row,
    invoice_items: itemsByInvoiceId.get(invoiceId) || [],
  };
}

function mapInvoiceItemRow(row) {
  return {
    id: row.id,
    invoiceId: row.invoice_id,
    planId: row.plan_id || null,
    title: row.title,
    description: row.description || "",
    amountKobo: Number(row.amount_kobo) || 0,
    amountNaira: koboToNaira(row.amount_kobo),
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null,
  };
}

async function fetchInvoiceItemsByInvoiceIds(pool, invoiceIds) {
  const ids = normalizeIdArray(invoiceIds);
  if (!ids.length) return new Map();

  const result = await pool.query(
    `
      SELECT
        id,
        invoice_id,
        plan_id,
        title,
        description,
        amount_kobo,
        created_at,
        updated_at
      FROM sf_fee_invoice_items
      WHERE invoice_id = ANY($1::uuid[])
      ORDER BY created_at ASC, id ASC
    `,
    [ids]
  );

  const itemsByInvoiceId = new Map();
  for (const row of result.rows) {
    const invoiceId = row.invoice_id;
    if (!itemsByInvoiceId.has(invoiceId)) {
      itemsByInvoiceId.set(invoiceId, []);
    }
    itemsByInvoiceId.get(invoiceId).push(mapInvoiceItemRow(row));
  }

  return itemsByInvoiceId;
}

async function fetchSchoolScopeUserIds(pool, schoolId, excludeUserId = null) {
  const normalizedSchoolId = normalizeOptionalText(schoolId);
  if (!normalizedSchoolId) return [];

  const result = await pool.query(
    `
      SELECT id
      FROM sf_users
      WHERE school_id = $1
        AND role = 'school'
    `,
    [normalizedSchoolId]
  );

  return result.rows
    .map((row) => normalizeOptionalText(row.id))
    .filter((userId) => userId && userId !== excludeUserId);
}

function mapInvoiceRow(row) {
  const items = Array.isArray(row.invoice_items) ? row.invoice_items : [];
  return {
    id: row.id,
    planId: row.plan_id || null,
    studentId: row.student_id,
    studentName: row.student_name || null,
    schoolId: row.school_id,
    schoolName: row.school_name || null,
    title: row.title,
    description: row.description || "",
    amountKobo: Number(row.amount_kobo) || 0,
    amountNaira: koboToNaira(row.amount_kobo),
    currency: row.currency || "NGN",
    status: row.status,
    dueAt: row.due_at || null,
    issuedByUserId: row.issued_by_user_id,
    invoiceNo: `SF-INV-${String(row.id || "").slice(0, 8).toUpperCase()}`,
    items,
    itemCount: items.length,
    paidAt: row.paid_at || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapPlanRow(row) {
  return {
    id: row.id,
    schoolId: row.school_id,
    schoolName: row.school_name || null,
    title: row.title,
    description: row.description || "",
    amountKobo: Number(row.amount_kobo) || 0,
    amountNaira: koboToNaira(row.amount_kobo),
    currency: row.currency || "NGN",
    termLabel: row.term_label || "",
    academicSession: row.academic_session || "",
    isActive: Boolean(row.is_active),
    createdByUserId: row.created_by_user_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapCategoryRow(row) {
  return {
    id: row.id,
    name: row.name,
    listingType: row.listing_type,
    status: row.status,
    isSystem: Boolean(row.is_system),
    schoolId: row.school_id || null,
    requestedByUserId: row.requested_by_user_id || null,
    approvedByUserId: row.approved_by_user_id || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapProductRow(row) {
  const averageRating = Number(row.average_rating || 0);
  const ratingCount = Number(row.rating_count || 0);
  const reportCount = Number(row.report_count || 0);
  const schoolWeight = Number(row.school_report_weight || 0);
  const studentWeight = Number(row.student_report_weight || 0);
  const sellerCredibility =
    row.seller_role === "student"
      ? computeCredibilityScore(
          Number(row.seller_school_report_weight || 0),
          Number(row.seller_student_report_weight || 0)
        )
      : null;

  return {
    id: row.id,
    sellerUserId: row.seller_user_id,
    sellerName: row.seller_name || null,
    sellerEmail: row.seller_email || null,
    sellerRole: row.seller_role,
    sellerCredibility,
    sellerVerified: Boolean(row.seller_verified),
    schoolId: row.school_id || null,
    schoolName: row.school_name || null,
    stateName: row.state_name || null,
    lgaName: row.lga_name || null,
    title: row.title,
    description: row.description || "",
    categoryId: row.category_id || null,
    categoryName: row.category_name || null,
    customCategoryName: row.custom_category_name || null,
    listingType: row.listing_type,
    mediaUrls: normalizeMediaItems(safeJsonParse(row.media_urls, []), 12),
    condition: row.condition || "new",
    priceKobo: Number(row.price_kobo) || 0,
    priceNaira: koboToNaira(row.price_kobo),
    quantityAvailable: Number(row.quantity_available) || 0,
    isActive: Boolean(row.is_active),
    moderationStatus: row.moderation_status || "active",
    moderationReason: row.moderation_reason || "",
    averageRating: Number.isFinite(averageRating) ? Number(averageRating.toFixed(2)) : 0,
    ratingCount,
    reportCount,
    schoolReportWeight: schoolWeight,
    studentReportWeight: studentWeight,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function marketOrderStatusLabel(row) {
  const status = row.status || "PendingCash";
  const paymentMode = row.payment_mode || "cash";

  if (status === "PendingCash") {
    if (paymentMode === "p2p") return "Awaiting P2P confirmation";
    if (paymentMode === "transfer") return "Awaiting bank transfer confirmation";
    return "Awaiting cash confirmation";
  }

  if (status === "CashConfirmed") {
    if (paymentMode === "card" && !row.claim_code_released_to_buyer_at) {
      return "Paid, waiting for seller handoff";
    }
    return "Ready for buyer claim";
  }

  if (status === "Completed") return "Completed";
  if (status === "Cancelled") return "Cancelled";
  return status;
}

function mapOrderRow(row, options = {}) {
  const viewerUserId = normalizeOptionalText(options.viewerUserId);
  const claimCodeReleasedAt = row.claim_code_released_to_buyer_at || null;
  const buyerCanViewCardClaimCode =
    (row.payment_mode || "cash") !== "card" || Boolean(claimCodeReleasedAt);
  const canViewClaimCode =
    !viewerUserId ||
    viewerUserId === row.seller_user_id ||
    (viewerUserId === row.buyer_user_id && buyerCanViewCardClaimCode);
  const canViewSellerPaymentDetails =
    !viewerUserId ||
    viewerUserId === row.buyer_user_id ||
    viewerUserId === row.seller_user_id;
  const paymentConfirmedAt =
    row.payment_confirmed_at || row.cash_confirmed_by_seller_at || null;
  return {
    id: row.id,
    productId: row.product_id,
    productTitle: row.product_title || null,
    buyerUserId: row.buyer_user_id,
    buyerName: row.buyer_name || null,
    sellerUserId: row.seller_user_id,
    sellerName: row.seller_name || null,
    quantity: Number(row.quantity) || 1,
    unitPriceKobo: Number(row.unit_price_kobo) || 0,
    totalAmountKobo: Number(row.total_amount_kobo) || 0,
    platformFeeRateBps: Number(row.platform_fee_rate_bps) || 200,
    platformFeeKobo: Number(row.platform_fee_kobo) || 0,
    sellerNetKobo: Number(row.seller_net_kobo) || 0,
    unitPriceNaira: koboToNaira(row.unit_price_kobo),
    totalAmountNaira: koboToNaira(row.total_amount_kobo),
    platformFeeNaira: koboToNaira(row.platform_fee_kobo),
    sellerNetNaira: koboToNaira(row.seller_net_kobo),
    paymentMode: row.payment_mode || "cash",
    paymentProvider: row.payment_provider || null,
    buyerPaymentReference: row.buyer_payment_reference || "",
    status: row.status,
    statusLabel: marketOrderStatusLabel(row),
    claimCode: canViewClaimCode ? row.claim_code || null : null,
    cashConfirmedAt: row.cash_confirmed_by_seller_at || null,
    paymentConfirmedAt,
    claimCodeReleasedAt,
    claimedAt: row.claimed_by_buyer_at || null,
    sellerPaymentDetails: canViewSellerPaymentDetails
      ? {
          bankName: row.seller_bank_name || "",
          accountName: row.seller_account_name || "",
          accountNumber: row.seller_account_number || "",
        }
      : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapFeedPostRow(row) {
  return {
    id: row.id,
    authorUserId: row.author_user_id,
    authorName: row.author_name || null,
    authorRole: row.author_role || null,
    authorAvatarUrl: row.author_avatar_url || "",
    authorSchoolName: row.author_school_name || null,
    authorStateName: row.author_state_name || null,
    scopeType: row.scope_type,
    scopeStateName: row.scope_state_name || null,
    scopeSchoolId: row.scope_school_id || null,
    scopeSchoolName: row.scope_school_name || null,
    visibilityMode: normalizeFeedVisibilityMode(row.visibility_mode),
    visibilitySelectedUserIds: Array.isArray(row.visibility_selected_user_ids)
      ? row.visibility_selected_user_ids
      : [],
    title: row.title,
    body: row.body,
    commentsCount: Number(row.comments_count) || 0,
    reactionsCount: Number(row.reactions_count) || 0,
    reactionSummary: safeJsonParse(row.reaction_summary, {}),
    myReaction: row.my_reaction || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapFeedCommentRow(row) {
  return {
    id: row.id,
    postId: row.post_id,
    authorUserId: row.author_user_id,
    authorName: row.author_name || null,
    authorRole: row.author_role || null,
    body: row.body,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function bootstrapCommerceFeedSchema(pool) {
  const schemaSql = `
    CREATE TABLE IF NOT EXISTS sf_fee_plans (
      id UUID PRIMARY KEY,
      school_id UUID NOT NULL REFERENCES sf_schools(id) ON DELETE CASCADE,
      created_by_user_id UUID NOT NULL REFERENCES sf_users(id) ON DELETE RESTRICT,
      title TEXT NOT NULL,
      description TEXT,
      amount_kobo INTEGER NOT NULL CHECK (amount_kobo > 0),
      currency TEXT NOT NULL DEFAULT 'NGN',
      term_label TEXT,
      academic_session TEXT,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_sf_fee_plans_school
      ON sf_fee_plans(school_id);
    CREATE INDEX IF NOT EXISTS idx_sf_fee_plans_active
      ON sf_fee_plans(is_active);

    CREATE TABLE IF NOT EXISTS sf_fee_invoices (
      id UUID PRIMARY KEY,
      plan_id UUID REFERENCES sf_fee_plans(id) ON DELETE SET NULL,
      student_id UUID NOT NULL REFERENCES sf_users(id) ON DELETE CASCADE,
      school_id UUID NOT NULL REFERENCES sf_schools(id) ON DELETE RESTRICT,
      issued_by_user_id UUID NOT NULL REFERENCES sf_users(id) ON DELETE RESTRICT,
      title TEXT NOT NULL,
      description TEXT,
      amount_kobo INTEGER NOT NULL CHECK (amount_kobo > 0),
      currency TEXT NOT NULL DEFAULT 'NGN',
      status TEXT NOT NULL DEFAULT 'Unpaid' CHECK (status IN ('Unpaid', 'PendingConfirmation', 'Paid', 'Cancelled')),
      due_at TIMESTAMPTZ,
      paid_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_sf_fee_invoices_student
      ON sf_fee_invoices(student_id);
    CREATE INDEX IF NOT EXISTS idx_sf_fee_invoices_school
      ON sf_fee_invoices(school_id);
    CREATE INDEX IF NOT EXISTS idx_sf_fee_invoices_status
      ON sf_fee_invoices(status);

    CREATE TABLE IF NOT EXISTS sf_fee_invoice_items (
      id UUID PRIMARY KEY,
      invoice_id UUID NOT NULL REFERENCES sf_fee_invoices(id) ON DELETE CASCADE,
      plan_id UUID REFERENCES sf_fee_plans(id) ON DELETE SET NULL,
      title TEXT NOT NULL,
      description TEXT,
      amount_kobo INTEGER NOT NULL CHECK (amount_kobo > 0),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_sf_fee_invoice_items_invoice
      ON sf_fee_invoice_items(invoice_id);
    CREATE INDEX IF NOT EXISTS idx_sf_fee_invoice_items_plan
      ON sf_fee_invoice_items(plan_id);

    CREATE TABLE IF NOT EXISTS sf_fee_payments (
      id UUID PRIMARY KEY,
      invoice_id UUID NOT NULL REFERENCES sf_fee_invoices(id) ON DELETE CASCADE,
      payer_user_id UUID NOT NULL REFERENCES sf_users(id) ON DELETE RESTRICT,
      receiver_user_id UUID REFERENCES sf_users(id) ON DELETE SET NULL,
      amount_kobo INTEGER NOT NULL CHECK (amount_kobo > 0),
      status TEXT NOT NULL DEFAULT 'PendingConfirmation' CHECK (status IN ('PendingConfirmation', 'Confirmed', 'Rejected')),
      confirmation_code TEXT NOT NULL,
      payment_method TEXT NOT NULL DEFAULT 'transfer' CHECK (payment_method IN ('transfer', 'cash', 'on_platform')),
      transaction_reference TEXT,
      paid_for_label TEXT,
      receipt_media JSONB NOT NULL DEFAULT '[]'::jsonb,
      notes TEXT,
      school_receipt_no TEXT,
      school_receipt_note TEXT,
      student_marked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      confirmed_at TIMESTAMPTZ,
      school_receipt_issued_at TIMESTAMPTZ,
      rejected_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_sf_fee_payments_invoice
      ON sf_fee_payments(invoice_id);
    CREATE INDEX IF NOT EXISTS idx_sf_fee_payments_status
      ON sf_fee_payments(status);

    CREATE TABLE IF NOT EXISTS sf_market_categories (
      id UUID PRIMARY KEY,
      name TEXT NOT NULL,
      normalized_name TEXT NOT NULL,
      listing_type TEXT NOT NULL CHECK (listing_type IN ('school', 'student')),
      status TEXT NOT NULL DEFAULT 'approved' CHECK (status IN ('approved', 'pending', 'rejected')),
      is_system BOOLEAN NOT NULL DEFAULT FALSE,
      school_id UUID REFERENCES sf_schools(id) ON DELETE CASCADE,
      requested_by_user_id UUID REFERENCES sf_users(id) ON DELETE SET NULL,
      approved_by_user_id UUID REFERENCES sf_users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_sf_market_categories_unique_scope
      ON sf_market_categories (
        normalized_name,
        listing_type,
        COALESCE(school_id, '00000000-0000-0000-0000-000000000000'::uuid)
      );

    CREATE TABLE IF NOT EXISTS sf_market_products (
      id UUID PRIMARY KEY,
      seller_user_id UUID NOT NULL REFERENCES sf_users(id) ON DELETE RESTRICT,
      seller_role TEXT NOT NULL CHECK (seller_role IN ('school', 'student')),
      school_id UUID REFERENCES sf_schools(id) ON DELETE SET NULL,
      state_name TEXT,
      lga_name TEXT,
      title TEXT NOT NULL,
      description TEXT,
      media_urls JSONB NOT NULL DEFAULT '[]'::jsonb,
      category_id UUID REFERENCES sf_market_categories(id) ON DELETE SET NULL,
      custom_category_name TEXT,
      listing_type TEXT NOT NULL CHECK (listing_type IN ('school', 'student')),
      condition TEXT NOT NULL DEFAULT 'new' CHECK (condition IN ('new', 'used')),
      price_kobo INTEGER NOT NULL CHECK (price_kobo > 0),
      quantity_available INTEGER NOT NULL DEFAULT 1 CHECK (quantity_available >= 0),
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      moderation_status TEXT NOT NULL DEFAULT 'active' CHECK (moderation_status IN ('active', 'hidden', 'removed')),
      moderation_reason TEXT,
      moderated_by_user_id UUID REFERENCES sf_users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_sf_market_products_seller
      ON sf_market_products(seller_user_id);
    CREATE INDEX IF NOT EXISTS idx_sf_market_products_scope
      ON sf_market_products(state_name, lga_name, school_id);
    CREATE INDEX IF NOT EXISTS idx_sf_market_products_status
      ON sf_market_products(is_active, moderation_status);

    CREATE TABLE IF NOT EXISTS sf_market_product_reviews (
      id UUID PRIMARY KEY,
      product_id UUID NOT NULL REFERENCES sf_market_products(id) ON DELETE CASCADE,
      reviewer_user_id UUID NOT NULL REFERENCES sf_users(id) ON DELETE CASCADE,
      rating INTEGER NOT NULL CHECK (rating >= 1 AND rating <= 5),
      review_text TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (product_id, reviewer_user_id)
    );

    CREATE INDEX IF NOT EXISTS idx_sf_market_reviews_product
      ON sf_market_product_reviews(product_id);

    CREATE TABLE IF NOT EXISTS sf_market_product_reports (
      id UUID PRIMARY KEY,
      product_id UUID NOT NULL REFERENCES sf_market_products(id) ON DELETE CASCADE,
      reporter_user_id UUID NOT NULL REFERENCES sf_users(id) ON DELETE CASCADE,
      reporter_role TEXT NOT NULL,
      weight INTEGER NOT NULL CHECK (weight > 0),
      reason TEXT NOT NULL,
      details TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (product_id, reporter_user_id)
    );

    CREATE INDEX IF NOT EXISTS idx_sf_market_reports_product
      ON sf_market_product_reports(product_id);

    CREATE TABLE IF NOT EXISTS sf_market_orders (
      id UUID PRIMARY KEY,
      product_id UUID NOT NULL REFERENCES sf_market_products(id) ON DELETE RESTRICT,
      buyer_user_id UUID NOT NULL REFERENCES sf_users(id) ON DELETE RESTRICT,
      seller_user_id UUID NOT NULL REFERENCES sf_users(id) ON DELETE RESTRICT,
      quantity INTEGER NOT NULL CHECK (quantity > 0),
      unit_price_kobo INTEGER NOT NULL CHECK (unit_price_kobo > 0),
      total_amount_kobo INTEGER NOT NULL CHECK (total_amount_kobo > 0),
      payment_mode TEXT NOT NULL DEFAULT 'cash' CHECK (payment_mode IN ('cash', 'p2p', 'transfer', 'card')),
      payment_provider TEXT,
      buyer_payment_reference TEXT,
      platform_fee_rate_bps INTEGER NOT NULL DEFAULT 200 CHECK (platform_fee_rate_bps >= 0 AND platform_fee_rate_bps <= 10000),
      platform_fee_kobo INTEGER NOT NULL DEFAULT 0 CHECK (platform_fee_kobo >= 0),
      seller_net_kobo INTEGER NOT NULL DEFAULT 0 CHECK (seller_net_kobo >= 0),
      status TEXT NOT NULL DEFAULT 'PendingCash' CHECK (status IN ('PendingCash', 'CashConfirmed', 'Completed', 'Cancelled')),
      claim_code TEXT,
      claim_code_generated_at TIMESTAMPTZ,
      cash_confirmed_by_seller_at TIMESTAMPTZ,
      payment_confirmed_at TIMESTAMPTZ,
      claim_code_released_to_buyer_at TIMESTAMPTZ,
      claimed_by_buyer_at TIMESTAMPTZ,
      notes TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_sf_market_orders_buyer
      ON sf_market_orders(buyer_user_id);
    CREATE INDEX IF NOT EXISTS idx_sf_market_orders_seller
      ON sf_market_orders(seller_user_id);
    CREATE INDEX IF NOT EXISTS idx_sf_market_orders_status
      ON sf_market_orders(status);

    CREATE TABLE IF NOT EXISTS sf_market_disputes (
      id UUID PRIMARY KEY,
      order_id UUID NOT NULL REFERENCES sf_market_orders(id) ON DELETE CASCADE,
      raised_by_user_id UUID NOT NULL REFERENCES sf_users(id) ON DELETE CASCADE,
      against_user_id UUID REFERENCES sf_users(id) ON DELETE SET NULL,
      reason TEXT NOT NULL,
      details TEXT,
      status TEXT NOT NULL DEFAULT 'Open' CHECK (status IN ('Open', 'Resolved', 'Rejected')),
      resolution_note TEXT,
      resolved_by_user_id UUID REFERENCES sf_users(id) ON DELETE SET NULL,
      resolved_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_sf_market_disputes_order
      ON sf_market_disputes(order_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_sf_market_disputes_status
      ON sf_market_disputes(status, created_at DESC);

    CREATE TABLE IF NOT EXISTS sf_feed_posts (
      id UUID PRIMARY KEY,
      author_user_id UUID NOT NULL REFERENCES sf_users(id) ON DELETE CASCADE,
      scope_type TEXT NOT NULL CHECK (scope_type IN ('federal', 'state', 'school')),
      scope_state_name TEXT,
      scope_school_id UUID REFERENCES sf_schools(id) ON DELETE CASCADE,
      visibility_mode TEXT NOT NULL DEFAULT 'everyone' CHECK (visibility_mode IN ('everyone', 'everyone_except', 'only_share_with')),
      visibility_selected_user_ids UUID[] NOT NULL DEFAULT ARRAY[]::uuid[],
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_sf_feed_posts_scope
      ON sf_feed_posts(scope_type, scope_state_name, scope_school_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS sf_feed_comments (
      id UUID PRIMARY KEY,
      post_id UUID NOT NULL REFERENCES sf_feed_posts(id) ON DELETE CASCADE,
      author_user_id UUID NOT NULL REFERENCES sf_users(id) ON DELETE CASCADE,
      body TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_sf_feed_comments_post
      ON sf_feed_comments(post_id, created_at ASC);

    CREATE TABLE IF NOT EXISTS sf_feed_reactions (
      id UUID PRIMARY KEY,
      post_id UUID NOT NULL REFERENCES sf_feed_posts(id) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES sf_users(id) ON DELETE CASCADE,
      reaction TEXT NOT NULL CHECK (reaction IN ('like', 'love', 'insightful', 'support')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (post_id, user_id)
    );
  `;

  await pool.query(schemaSql);
  const invoicesWithoutItems = await pool.query(
    `
      SELECT
        i.id,
        i.plan_id,
        i.title,
        i.description,
        i.amount_kobo,
        i.created_at,
        i.updated_at
      FROM sf_fee_invoices i
      WHERE NOT EXISTS (
        SELECT 1
        FROM sf_fee_invoice_items fii
        WHERE fii.invoice_id = i.id
      )
      ORDER BY i.created_at ASC, i.id ASC
    `
  );
  if (invoicesWithoutItems.rows.length) {
    const params = [];
    const values = [];
    let index = 1;
    for (const row of invoicesWithoutItems.rows) {
      params.push(
        makeId(),
        row.id,
        row.plan_id || null,
        row.title,
        row.description || null,
        Number(row.amount_kobo) || 0,
        row.created_at || nowIso(),
        row.updated_at || row.created_at || nowIso()
      );
      values.push(
        `($${index},$${index + 1},$${index + 2},$${index + 3},$${index + 4},$${index + 5},$${index + 6},$${index + 7})`
      );
      index += 8;
    }
    await pool.query(
      `
        INSERT INTO sf_fee_invoice_items (
          id,
          invoice_id,
          plan_id,
          title,
          description,
          amount_kobo,
          created_at,
          updated_at
        )
        VALUES ${values.join(", ")}
      `,
      params
    );
  }
  await pool.query(`
    ALTER TABLE sf_feed_posts
      ADD COLUMN IF NOT EXISTS visibility_mode TEXT NOT NULL DEFAULT 'everyone',
      ADD COLUMN IF NOT EXISTS visibility_selected_user_ids UUID[] NOT NULL DEFAULT ARRAY[]::uuid[]
  `);
  await pool.query(`
    UPDATE sf_feed_posts
    SET visibility_mode = 'everyone'
    WHERE visibility_mode IS NULL OR visibility_mode = ''
  `);
  await pool.query(`
    ALTER TABLE sf_feed_posts
      DROP CONSTRAINT IF EXISTS sf_feed_posts_visibility_mode_check
  `);
  await pool.query(`
    ALTER TABLE sf_feed_posts
      ADD CONSTRAINT sf_feed_posts_visibility_mode_check
      CHECK (visibility_mode IN ('everyone', 'everyone_except', 'only_share_with'))
  `);
  await createIndexIfColumnsExist(pool, {
    tableName: "sf_feed_posts",
    columnNames: ["visibility_mode", "created_at"],
    sql: `
      CREATE INDEX IF NOT EXISTS idx_sf_feed_posts_visibility_mode
        ON sf_feed_posts(visibility_mode, created_at DESC)
    `,
  });
  await createIndexIfColumnsExist(pool, {
    tableName: "sf_feed_posts",
    columnNames: ["visibility_selected_user_ids"],
    sql: `
      CREATE INDEX IF NOT EXISTS idx_sf_feed_posts_visibility_users
        ON sf_feed_posts USING GIN (visibility_selected_user_ids)
    `,
  });
  await pool.query(`
    ALTER TABLE sf_market_products
      ADD COLUMN IF NOT EXISTS media_urls JSONB NOT NULL DEFAULT '[]'::jsonb,
      ADD COLUMN IF NOT EXISTS custom_category_name TEXT
  `);
  await pool.query(`
    ALTER TABLE sf_fee_payments
      ADD COLUMN IF NOT EXISTS paid_for_label TEXT,
      ADD COLUMN IF NOT EXISTS payment_method TEXT NOT NULL DEFAULT 'transfer',
      ADD COLUMN IF NOT EXISTS transaction_reference TEXT,
      ADD COLUMN IF NOT EXISTS receipt_media JSONB NOT NULL DEFAULT '[]'::jsonb,
      ADD COLUMN IF NOT EXISTS school_receipt_no TEXT,
      ADD COLUMN IF NOT EXISTS school_receipt_note TEXT,
      ADD COLUMN IF NOT EXISTS school_receipt_issued_at TIMESTAMPTZ
  `);
  await pool.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        WHERE t.relname = 'sf_fee_payments'
          AND c.conname = 'sf_fee_payments_payment_method_check'
      ) THEN
        ALTER TABLE sf_fee_payments
          ADD CONSTRAINT sf_fee_payments_payment_method_check
          CHECK (payment_method IN ('transfer', 'cash', 'on_platform'));
      END IF;
    END
    $$;
  `);

  await pool.query(`
    ALTER TABLE sf_fee_payments
      ADD COLUMN IF NOT EXISTS payment_provider TEXT,
      ADD COLUMN IF NOT EXISTS provider_reference TEXT,
      ADD COLUMN IF NOT EXISTS checkout_url TEXT,
      ADD COLUMN IF NOT EXISTS access_code TEXT
  `);

  await pool.query(`
    ALTER TABLE sf_fee_invoices
      ADD COLUMN IF NOT EXISTS last_reminded_at TIMESTAMPTZ
  `);

  await pool.query(`
    ALTER TABLE sf_fee_payments
      DROP CONSTRAINT IF EXISTS sf_fee_payments_status_check
  `);
  await pool.query(`
    ALTER TABLE sf_fee_payments
      ADD CONSTRAINT sf_fee_payments_status_check
      CHECK (status IN ('PendingConfirmation', 'Confirmed', 'Rejected', 'CheckoutPending'))
  `);

  await pool.query(`
    ALTER TABLE sf_market_orders
      ADD COLUMN IF NOT EXISTS payment_mode TEXT NOT NULL DEFAULT 'cash',
      ADD COLUMN IF NOT EXISTS payment_provider TEXT,
      ADD COLUMN IF NOT EXISTS buyer_payment_reference TEXT,
      ADD COLUMN IF NOT EXISTS platform_fee_rate_bps INTEGER NOT NULL DEFAULT 200,
      ADD COLUMN IF NOT EXISTS platform_fee_kobo INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS seller_net_kobo INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS payment_confirmed_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS claim_code_released_to_buyer_at TIMESTAMPTZ
  `);
  await pool.query(`
    UPDATE sf_market_orders
    SET
      platform_fee_rate_bps = CASE
        WHEN platform_fee_rate_bps IS NULL OR platform_fee_rate_bps < 0 THEN 200
        ELSE platform_fee_rate_bps
      END,
      platform_fee_kobo = CASE
        WHEN platform_fee_kobo IS NULL OR platform_fee_kobo < 0
          THEN GREATEST(0, CAST(ROUND(total_amount_kobo * 0.02) AS INTEGER))
        ELSE platform_fee_kobo
      END,
      seller_net_kobo = CASE
        WHEN seller_net_kobo IS NULL OR seller_net_kobo <= 0
          THEN GREATEST(
            0,
            total_amount_kobo -
              COALESCE(
                platform_fee_kobo,
                CAST(ROUND(total_amount_kobo * 0.02) AS INTEGER)
              )
          )
        ELSE seller_net_kobo
      END
    WHERE
      platform_fee_rate_bps IS NULL
      OR platform_fee_kobo IS NULL
      OR seller_net_kobo IS NULL
      OR seller_net_kobo <= 0
  `);
  await pool.query(`
    UPDATE sf_market_orders
    SET payment_confirmed_at = cash_confirmed_by_seller_at
    WHERE payment_confirmed_at IS NULL AND cash_confirmed_by_seller_at IS NOT NULL
  `);
  await pool.query(`
    ALTER TABLE sf_market_orders
      DROP CONSTRAINT IF EXISTS sf_market_orders_payment_mode_check
  `);
  await pool.query(`
    ALTER TABLE sf_market_orders
      ADD CONSTRAINT sf_market_orders_payment_mode_check
      CHECK (payment_mode IN ('cash', 'p2p', 'transfer', 'card'))
  `);

  const categorySeedRows = [
    ...SYSTEM_SCHOOL_CATEGORIES.map((name) => ({ name, listingType: "school" })),
    ...SYSTEM_STUDENT_CATEGORIES.map((name) => ({ name, listingType: "student" })),
  ];

  for (const row of categorySeedRows) {
    const normalized = row.name.trim().toLowerCase();
    await pool.query(
      `
        INSERT INTO sf_market_categories (
          id,
          name,
          normalized_name,
          listing_type,
          status,
          is_system,
          school_id,
          requested_by_user_id,
          approved_by_user_id,
          created_at,
          updated_at
        )
        VALUES ($1,$2,$3,$4,'approved',TRUE,NULL,NULL,NULL,$5,$6)
        ON CONFLICT (
          normalized_name,
          listing_type,
          COALESCE(school_id, '00000000-0000-0000-0000-000000000000'::uuid)
        )
        DO NOTHING
      `,
      [makeId(), row.name.trim(), normalized, row.listingType, nowIso(), nowIso()]
    );
  }
}

function registerCommerceFeedRoutes({
  app,
  pool,
  auth,
  asyncRoute,
  requireRole,
  ROLE,
  notifyUsers = null,
  auditEvent = null,
  paymentRail = null,
  paymentRails = null,
}) {
  const normalizedPaymentRails = paymentRails || (paymentRail ? { [paymentRail.getStatus?.().provider || "paystack"]: paymentRail } : {});
  const safeNotify =
    typeof notifyUsers === "function"
      ? (userIds, payload) => {
          notifyUsers(userIds, payload).catch((error) => {
            console.error(
              "Commerce notification error:",
              error?.message || error
            );
          });
        }
      : () => {};
  const safeAudit =
    typeof auditEvent === "function"
      ? (payload) => {
          auditEvent(payload).catch((error) => {
            console.error("Commerce audit event error:", error?.message || error);
          });
        }
      : () => {};
  const safeInboxMessage = ({ senderUserId, recipientUserId, body }) => {
    const senderId = normalizeOptionalText(senderUserId);
    const recipientId = normalizeOptionalText(recipientUserId);
    const text = normalizeText(body);
    if (!senderId || !recipientId || !text) return;
    pool
      .query(
        `
          INSERT INTO sf_messages (
            id,
            sender_user_id,
            recipient_user_id,
            body,
            is_broadcast,
            created_at
          )
          VALUES ($1,$2,$3,$4,FALSE,$5)
        `,
        [makeId(), senderId, recipientId, text.slice(0, 4000), nowIso()]
      )
      .catch((error) => {
        console.error("Commerce inbox message error:", error?.message || error);
      });
  };

  const availablePaymentRails = Object.fromEntries(
    Object.entries(normalizedPaymentRails).filter(([, rail]) =>
      typeof rail.isReady === "function" ? rail.isReady() : false
    )
  );
  const onlineCheckoutReady = Object.keys(availablePaymentRails).length > 0;

  function mapPaymentRow(row, actor) {
    const isStudent = actor && actor.role === ROLE.STUDENT;
    const status = row.status || "PendingConfirmation";
    return {
      id: row.id,
      invoiceId: row.invoice_id,
      invoiceTitle: row.invoice_title || "",
      studentId: row.student_id,
      studentName: row.student_name || "",
      schoolId: row.school_id,
      schoolName: row.school_name || "",
      amountKobo: Number(row.amount_kobo) || 0,
      amountNaira: koboToNaira(row.amount_kobo),
      status,
      paymentMethod: row.payment_method || "transfer",
      paymentProvider: row.payment_provider || null,
      providerStatus:
        row.status === "CheckoutPending"
          ? "pending"
          : row.status === "Confirmed"
          ? "success"
          : row.status === "Rejected"
          ? "failed"
          : "",
      providerReference: row.provider_reference || "",
      checkoutUrl: row.checkout_url || "",
      checkoutAccessCode: row.access_code || "",
      transactionReference: row.transaction_reference || "",
      notes: row.notes || "",
      paidForLabel: row.paid_for_label || row.invoice_title || "",
      receiptMedia: normalizeMediaItems(
        safeJsonParse(row.receipt_media, []),
        12
      ),
      schoolReceiptNo: row.school_receipt_no || "",
      schoolReceiptNote: row.school_receipt_note || "",
      schoolReceiptIssuedAt: row.school_receipt_issued_at || null,
      confirmationCode:
        isStudent && status === "PendingConfirmation"
          ? row.confirmation_code
          : null,
      studentMarkedAt: row.student_marked_at,
      confirmedAt: row.confirmed_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  async function confirmFeePaymentOnline(paymentRow, invoiceRow, options = {}) {
    const {
      actorUserId,
      actorRole,
      via = "webhook",
      schoolReceiptNote = "",
    } = options;

    const receiptNo = `SF-REC-${new Date()
      .toISOString()
      .slice(0, 10)
      .replace(/-/g, "")}-${makeCode(6)}`;

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `
          UPDATE sf_fee_payments
          SET
            status = 'Confirmed',
            receiver_user_id = $1,
            confirmed_at = $2,
            school_receipt_no = $3,
            school_receipt_note = $4,
            school_receipt_issued_at = $5,
            updated_at = $6
          WHERE id = $7
        `,
        [
          invoiceRow.issued_by_user_id || null,
          nowIso(),
          receiptNo,
          schoolReceiptNote,
          nowIso(),
          nowIso(),
          paymentRow.id,
        ]
      );

      await client.query(
        `
          UPDATE sf_fee_invoices
          SET
            status = 'Paid',
            paid_at = $1,
            updated_at = $2
          WHERE id = $3
        `,
        [nowIso(), nowIso(), paymentRow.invoice_id]
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    const invoice = await fetchInvoiceById(pool, paymentRow.invoice_id);

    const schoolUserIds = invoiceRow.school_id
      ? await fetchSchoolScopeUserIds(pool, invoiceRow.school_id, actorUserId)
      : [];

    const recipients = Array.from(
      new Set(
        [
          paymentRow.payer_user_id,
          invoiceRow.issued_by_user_id,
          ...schoolUserIds,
        ].filter(Boolean)
      )
    );

    safeNotify(recipients, {
      actorUserId: actorUserId || paymentRow.payer_user_id,
      type: "fee_payment_confirmed",
      title: "School fee payment confirmed",
      body: `Your online payment was confirmed. Receipt No: ${receiptNo}.`,
      entityType: "fee_payment",
      entityId: paymentRow.id,
    });

    safeAudit({
      actorUserId: actorUserId || paymentRow.payer_user_id,
      actorRole: actorRole || "system",
      eventType: "fees.payment_confirmed",
      status: "success",
      entityType: "fee_payment",
      entityId: paymentRow.id,
      summary: `Online fee payment confirmed via ${via}.`,
      requestMethod: "POST",
      requestPath: `/fees/payment-provider/${via}`,
      requestIp: "",
      metadata: {
        invoiceId: paymentRow.invoice_id,
        receiptNo,
        provider: paymentRow.payment_provider,
        providerReference: paymentRow.provider_reference,
        via,
      },
    });

    return {
      invoice: mapInvoiceRow(invoice),
      receipt: {
        receiptNo,
        issuedAt: nowIso(),
        note: schoolReceiptNote || "",
      },
    };
  }

  app.get(
    "/fees/payment-provider/status",
    auth,
    requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const providers = Object.values(normalizedPaymentRails)
        .filter((rail) => typeof rail.getStatus === "function")
        .map((rail) => rail.getStatus());
      const readyProviders = providers.filter((p) => p.available);
      return res.json({
        available: readyProviders.length > 0,
        providers,
        defaultProvider: readyProviders[0]?.provider || null,
      });
    })
  );

  app.get(
    "/fees/plans",
    auth,
    requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const actor = req.user;
      const params = [];
      const clauses = ["fp.is_active = TRUE"];

      if (actor.role === ROLE.STUDENT) {
        if (!actor.school_id) return res.json([]);
        params.push(actor.school_id);
        clauses.push(`fp.school_id = $${params.length}`);
      } else if (actor.role === ROLE.SCHOOL) {
        if (!actor.school_id) return res.json([]);
        params.push(actor.school_id);
        clauses.push(`fp.school_id = $${params.length}`);
      } else if (actor.role === ROLE.STATE) {
        if (!actor.state_name) return res.json([]);
        params.push(actor.state_name.toLowerCase());
        clauses.push(`LOWER(s.state_name) = $${params.length}`);
      } else {
        const schoolId = normalizeOptionalText(req.query.schoolId);
        if (schoolId) {
          params.push(schoolId);
          clauses.push(`fp.school_id = $${params.length}`);
        }
      }

      const query = `
        SELECT
          fp.*,
          s.name AS school_name
        FROM sf_fee_plans fp
        JOIN sf_schools s ON s.id = fp.school_id
        WHERE ${clauses.join(" AND ")}
        ORDER BY fp.created_at DESC
        LIMIT 500
      `;
      const result = await pool.query(query, params);
      return res.json(result.rows.map(mapPlanRow));
    })
  );

  app.post(
    "/fees/plans",
    auth,
    requireRole([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const actor = req.user;
      const title = normalizeText(req.body.title);
      const description = normalizeOptionalText(req.body.description);
      const termLabel = normalizeOptionalText(req.body.termLabel);
      const academicSession = normalizeOptionalText(req.body.academicSession);
      const amountKobo = toKobo({
        amountKobo: req.body.amountKobo,
        amountNaira: req.body.amountNaira,
      });
      const requestedSchoolId = normalizeOptionalText(req.body.schoolId);

      if (!title) return res.status(400).json({ error: "Plan title is required" });
      if (!amountKobo) {
        return res.status(400).json({ error: "A valid plan amount is required" });
      }

      let schoolId = actor.school_id || null;
      if (actor.role !== ROLE.SCHOOL) {
        schoolId = requestedSchoolId;
      }

      if (!schoolId) {
        return res.status(400).json({ error: "School is required for fee plan" });
      }

      const school = await fetchSchoolById(pool, schoolId);
      if (!school) return res.status(404).json({ error: "School not found" });
      if (!actorCanAccessSchool(actor, school)) {
        return res.status(403).json({ error: "School is outside your scope" });
      }

      const planId = makeId();
      await pool.query(
        `
          INSERT INTO sf_fee_plans (
            id, school_id, created_by_user_id, title, description,
            amount_kobo, currency, term_label, academic_session,
            is_active, created_at, updated_at
          )
          VALUES ($1,$2,$3,$4,$5,$6,'NGN',$7,$8,TRUE,$9,$10)
        `,
        [
          planId,
          schoolId,
          actor.id,
          title.slice(0, 240),
          description,
          amountKobo,
          termLabel,
          academicSession,
          nowIso(),
          nowIso(),
        ]
      );

      const created = await pool.query(
        `
          SELECT fp.*, s.name AS school_name
          FROM sf_fee_plans fp
          JOIN sf_schools s ON s.id = fp.school_id
          WHERE fp.id = $1
          LIMIT 1
        `,
        [planId]
      );
      return res.status(201).json(mapPlanRow(created.rows[0]));
    })
  );

  app.get(
    "/fees/invoices",
    auth,
    requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const actor = req.user;
      const params = [];
      const clauses = ["1=1"];

      if (actor.role === ROLE.STUDENT) {
        params.push(actor.id);
        clauses.push(`i.student_id = $${params.length}`);
      } else if (actor.role === ROLE.SCHOOL) {
        if (!actor.school_id) return res.json([]);
        params.push(actor.school_id);
        clauses.push(`i.school_id = $${params.length}`);
      } else if (actor.role === ROLE.STATE) {
        if (!actor.state_name) return res.json([]);
        params.push(actor.state_name.toLowerCase());
        clauses.push(`LOWER(s.state_name) = $${params.length}`);
      }

      const studentId = normalizeOptionalText(req.query.studentId);
      if (studentId && actor.role !== ROLE.STUDENT) {
        params.push(studentId);
        clauses.push(`i.student_id = $${params.length}`);
      }

      const status = normalizeOptionalText(req.query.status);
      if (status) {
        params.push(status);
        clauses.push(`i.status = $${params.length}`);
      }

      const query = `
        SELECT
          i.*,
          student.name AS student_name,
          s.name AS school_name,
          s.state_name AS school_state_name,
          s.lga_name AS school_lga_name
        FROM sf_fee_invoices i
        JOIN sf_users student ON student.id = i.student_id
        JOIN sf_schools s ON s.id = i.school_id
        WHERE ${clauses.join(" AND ")}
        ORDER BY i.created_at DESC
        LIMIT 1000
      `;
      const result = await pool.query(query, params);
      const itemsByInvoiceId = await fetchInvoiceItemsByInvoiceIds(
        pool,
        result.rows.map((row) => row.id)
      );
      return res.json(
        result.rows.map((row) =>
          mapInvoiceRow({
            ...row,
            invoice_items: itemsByInvoiceId.get(row.id) || [],
          })
        )
      );
    })
  );

  app.post(
    "/fees/invoices",
    auth,
    requireRole([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const actor = req.user;
      const studentIds = normalizeIdArray(req.body.studentIds);
      const planId = normalizeOptionalText(req.body.planId);
      const titleInput = normalizeText(req.body.title);
      const description = normalizeOptionalText(req.body.description);
      const dueAtInput = normalizeOptionalText(req.body.dueAt);
      const dueAt = dueAtInput ? new Date(dueAtInput) : null;
      const requestedSchoolId = normalizeOptionalText(req.body.schoolId);

      if (!studentIds.length) {
        return res
          .status(400)
          .json({ error: "Provide at least one student for invoicing" });
      }
      if (dueAt && Number.isNaN(dueAt.getTime())) {
        return res.status(400).json({ error: "Invalid due date format" });
      }

      let plan = null;
      if (planId) {
        const result = await pool.query(
          `
            SELECT fp.*, s.name AS school_name, s.state_name, s.lga_name
            FROM sf_fee_plans fp
            JOIN sf_schools s ON s.id = fp.school_id
            WHERE fp.id = $1
            LIMIT 1
          `,
          [planId]
        );
        plan = result.rows[0] || null;
        if (!plan) return res.status(404).json({ error: "Fee plan not found" });
        if (
          !actorCanAccessSchool(actor, {
            id: plan.school_id,
            state_name: plan.state_name,
          })
        ) {
          return res.status(403).json({ error: "Plan is outside your scope" });
        }
      }

      let schoolId = plan?.school_id || null;
      if (!schoolId) schoolId = actor.role === ROLE.SCHOOL ? actor.school_id : requestedSchoolId;
      if (!schoolId) {
        return res.status(400).json({ error: "School is required for invoice issuance" });
      }

      const school = await fetchSchoolById(pool, schoolId);
      if (!school) return res.status(404).json({ error: "School not found" });
      if (!actorCanAccessSchool(actor, school)) {
        return res.status(403).json({ error: "School is outside your scope" });
      }

      const studentQuery = await pool.query(
        `
          SELECT id, school_id, state_name, role
          FROM sf_users
          WHERE id = ANY($1::uuid[])
        `,
        [studentIds]
      );
      if (studentQuery.rows.length !== studentIds.length) {
        return res.status(404).json({ error: "One or more students were not found" });
      }

      for (const row of studentQuery.rows) {
        if (row.role !== "student") {
          return res.status(400).json({ error: "Invoices can only be issued to students" });
        }
        if (String(row.school_id || "") !== String(schoolId)) {
          return res
            .status(400)
            .json({ error: "All selected students must belong to the selected school" });
        }
        if (!actorCanAccessStudent(actor, row)) {
          return res
            .status(403)
            .json({ error: "One or more selected students are outside your scope" });
        }
      }

      const amountKobo = plan
        ? Number(plan.amount_kobo)
        : toKobo({ amountKobo: req.body.amountKobo, amountNaira: req.body.amountNaira });
      if (!amountKobo) {
        return res.status(400).json({ error: "A valid invoice amount is required" });
      }

      const title = titleInput || plan?.title || "School Fees Invoice";
      const createdIds = [];
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        for (const studentId of studentIds) {
          const invoiceId = makeId();
          createdIds.push(invoiceId);
          const invoiceTitle = title.slice(0, 240);
          const invoiceDescription = description || plan?.description || null;
          await client.query(
            `
              INSERT INTO sf_fee_invoices (
                id, plan_id, student_id, school_id, issued_by_user_id, title,
                description, amount_kobo, currency, status, due_at, paid_at,
                created_at, updated_at
              )
              VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'NGN','Unpaid',$9,NULL,$10,$11)
            `,
            [
              invoiceId,
              plan?.id || null,
              studentId,
              schoolId,
              actor.id,
              invoiceTitle,
              invoiceDescription,
              amountKobo,
              dueAt ? dueAt.toISOString() : null,
              nowIso(),
              nowIso(),
            ]
          );
          await client.query(
            `
              INSERT INTO sf_fee_invoice_items (
                id,
                invoice_id,
                plan_id,
                title,
                description,
                amount_kobo,
                created_at,
                updated_at
              )
              VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
            `,
            [
              makeId(),
              invoiceId,
              plan?.id || null,
              invoiceTitle,
              invoiceDescription,
              amountKobo,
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

      const created = await pool.query(
        `
          SELECT
            i.*,
            student.name AS student_name,
            school.name AS school_name
          FROM sf_fee_invoices i
          JOIN sf_users student ON student.id = i.student_id
          JOIN sf_schools school ON school.id = i.school_id
          WHERE i.id = ANY($1::uuid[])
          ORDER BY i.created_at DESC
        `,
        [createdIds]
      );
      const itemsByInvoiceId = await fetchInvoiceItemsByInvoiceIds(pool, createdIds);

      safeNotify(studentIds, {
        actorUserId: actor.id,
        type: "fee_invoice_issued",
        title: `New fee invoice${plan?.title ? `: ${plan.title.slice(0, 100)}` : ""}`,
        body: `${actor.name || "School"} issued a fee invoice for your account.`,
        entityType: "fee_invoice",
        entityId: createdIds[0] || null,
      });
      safeAudit({
        actorUserId: actor.id,
        actorRole: actor.role,
        eventType: "fees.invoice_issued",
        status: "success",
        entityType: "fee_invoice",
        entityId: createdIds[0] || null,
        summary: "Fee invoices issued to students.",
        requestMethod: req.method,
        requestPath: req.originalUrl || req.path,
        requestIp:
          normalizeText(req.headers["x-forwarded-for"]).split(",")[0] ||
          normalizeText(req.ip || req.socket?.remoteAddress || ""),
        metadata: {
          invoiceCount: createdIds.length,
          studentIds,
          schoolId: schoolId || null,
        },
      });

      return res.status(201).json(
        created.rows.map((row) =>
          mapInvoiceRow({
            ...row,
            invoice_items: itemsByInvoiceId.get(row.id) || [],
          })
        )
      );
    })
  );

  app.post(
    "/fees/invoices/from-plans",
    auth,
    requireRole([ROLE.STUDENT]),
    asyncRoute(async (req, res) => {
      const actor = req.user;
      const planIds = normalizeIdArray(req.body.planIds);
      const dueAtInput = normalizeOptionalText(req.body.dueAt);
      const dueAt = dueAtInput ? new Date(dueAtInput) : null;

      if (!actor.school_id) {
        return res
          .status(400)
          .json({ error: "Student must belong to a school before creating fee invoices" });
      }
      if (!planIds.length) {
        return res.status(400).json({ error: "Select at least one fee plan" });
      }
      if (dueAt && Number.isNaN(dueAt.getTime())) {
        return res.status(400).json({ error: "Invalid due date format" });
      }

      const plansResult = await pool.query(
        `
          SELECT
            fp.*,
            s.name AS school_name,
            s.state_name,
            s.lga_name
          FROM sf_fee_plans fp
          JOIN sf_schools s ON s.id = fp.school_id
          WHERE fp.id = ANY($1::uuid[])
            AND fp.is_active = TRUE
          ORDER BY fp.created_at ASC, fp.id ASC
        `,
        [planIds]
      );
      const plans = plansResult.rows;
      if (plans.length !== planIds.length) {
        return res
          .status(404)
          .json({ error: "One or more selected fee plans no longer exist" });
      }

      const schoolId = plans[0]?.school_id || null;
      if (!schoolId || String(schoolId) !== String(actor.school_id)) {
        return res
          .status(403)
          .json({ error: "Selected fee plans must belong to your school" });
      }
      if (plans.some((plan) => String(plan.school_id) !== String(schoolId))) {
        return res
          .status(400)
          .json({ error: "All selected plans must belong to the same school" });
      }

      const existingResult = await pool.query(
        `
          SELECT DISTINCT
            i.id,
            i.status,
            fii.plan_id
          FROM sf_fee_invoices i
          JOIN sf_fee_invoice_items fii ON fii.invoice_id = i.id
          WHERE i.student_id = $1
            AND i.status <> 'Cancelled'
            AND fii.plan_id = ANY($2::uuid[])
        `,
        [actor.id, planIds]
      );
      if (existingResult.rows.length) {
        return res.status(409).json({
          error:
            "One or more selected fee plans already have an existing invoice record. Open the existing invoice instead of creating a duplicate.",
          existingInvoices: existingResult.rows.map((row) => ({
            invoiceId: row.id,
            planId: row.plan_id,
            status: row.status,
          })),
        });
      }

      const amountKobo = plans.reduce(
        (sum, plan) => sum + (Number(plan.amount_kobo) || 0),
        0
      );
      if (!amountKobo) {
        return res
          .status(400)
          .json({ error: "Selected fee plans must have a valid amount" });
      }

      const invoiceId = makeId();
      const invoiceTitle =
        plans.length === 1
          ? plans[0].title
          : `Combined School Fees (${plans.length} items)`;
      const invoiceDescription =
        plans.length === 1
          ? plans[0].description || null
          : plans.map((plan) => plan.title).join(", ");

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(
          `
            INSERT INTO sf_fee_invoices (
              id,
              plan_id,
              student_id,
              school_id,
              issued_by_user_id,
              title,
              description,
              amount_kobo,
              currency,
              status,
              due_at,
              paid_at,
              created_at,
              updated_at
            )
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'NGN','Unpaid',$9,NULL,$10,$11)
          `,
          [
            invoiceId,
            plans.length === 1 ? plans[0].id : null,
            actor.id,
            schoolId,
            actor.id,
            invoiceTitle.slice(0, 240),
            invoiceDescription,
            amountKobo,
            dueAt ? dueAt.toISOString() : null,
            nowIso(),
            nowIso(),
          ]
        );

        for (const plan of plans) {
          await client.query(
            `
              INSERT INTO sf_fee_invoice_items (
                id,
                invoice_id,
                plan_id,
                title,
                description,
                amount_kobo,
                created_at,
                updated_at
              )
              VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
            `,
            [
              makeId(),
              invoiceId,
              plan.id,
              plan.title.slice(0, 240),
              plan.description || null,
              Number(plan.amount_kobo) || 0,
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

      const createdInvoice = await fetchInvoiceById(pool, invoiceId);
      const schoolUserIds = await fetchSchoolScopeUserIds(pool, schoolId, actor.id);
      safeNotify(schoolUserIds, {
        actorUserId: actor.id,
        type: "fee_invoice_requested",
        title: "Student generated a fee invoice",
        body: `${actor.name || "Student"} selected ${plans.length} fee item${plans.length === 1 ? "" : "s"} and generated an invoice.`,
        entityType: "fee_invoice",
        entityId: invoiceId,
      });
      safeAudit({
        actorUserId: actor.id,
        actorRole: actor.role,
        eventType: "fees.invoice_self_generated",
        status: "success",
        entityType: "fee_invoice",
        entityId: invoiceId,
        summary: "Student generated a fee invoice from school fee plans.",
        requestMethod: req.method,
        requestPath: req.originalUrl || req.path,
        requestIp:
          normalizeText(req.headers["x-forwarded-for"]).split(",")[0] ||
          normalizeText(req.ip || req.socket?.remoteAddress || ""),
        metadata: {
          schoolId,
          planIds,
          itemCount: plans.length,
          amountKobo,
        },
      });

      return res.status(201).json(mapInvoiceRow(createdInvoice));
    })
  );

  app.post(
    "/fees/invoices/:id/mark-paid",
    auth,
    requireRole([ROLE.STUDENT]),
    asyncRoute(async (req, res) => {
      const invoiceId = normalizeText(req.params.id);
      const invoice = await fetchInvoiceById(pool, invoiceId);
      if (!invoice) return res.status(404).json({ error: "Invoice not found" });
      if (invoice.student_id !== req.user.id) {
        return res.status(403).json({ error: "Invoice is outside your scope" });
      }
      if (invoice.status === "Paid") {
        return res.status(409).json({ error: "Invoice is already paid" });
      }

      const paidForLabel =
        normalizeOptionalText(req.body.paidForLabel || req.body.paidFor) ||
        invoice.title;
      const paymentMethodInput = normalizeText(req.body.paymentMethod).toLowerCase();
      const paymentMethod = ["transfer", "cash", "on_platform"].includes(
        paymentMethodInput
      )
        ? paymentMethodInput
        : "transfer";

      if (paymentMethod === "on_platform") {
        return res.status(400).json({
          error:
            "Use the online checkout flow to pay on the platform.",
        });
      }
      const transactionReference = normalizeOptionalText(
        req.body.transactionReference
      );
      const receiptInput = Array.isArray(req.body.receiptMedia)
        ? req.body.receiptMedia
        : normalizeOptionalText(req.body.receiptUrl)
        ? [{ kind: "image", url: normalizeOptionalText(req.body.receiptUrl) }]
        : [];
      const receiptMedia = normalizeMediaItems(receiptInput, 8);
      const receiptRequired = paymentMethod !== "on_platform";
      if (receiptRequired && !receiptMedia.length) {
        return res.status(400).json({
          error:
            "Receipt upload is required. Attach receipt image/video/PDF before submitting payment.",
        });
      }

      const existingPending = await pool.query(
        `
          SELECT id, confirmation_code
          FROM sf_fee_payments
          WHERE invoice_id = $1 AND status = 'PendingConfirmation'
          ORDER BY created_at DESC
          LIMIT 1
        `,
        [invoice.id]
      );

      if (existingPending.rows[0]) {
        return res.status(409).json({
          error:
            "A pending payment confirmation already exists for this invoice. Wait for school confirmation or contact admin.",
          payment: {
            id: existingPending.rows[0].id,
            confirmationCode: existingPending.rows[0].confirmation_code,
          },
        });
      }

      const paymentId = makeId();
      const confirmationCode = makeCode(6);

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(
          `
            INSERT INTO sf_fee_payments (
              id, invoice_id, payer_user_id, receiver_user_id, amount_kobo,
              status, confirmation_code, payment_method, transaction_reference,
              paid_for_label, receipt_media, notes,
              payment_provider, provider_reference, checkout_url, access_code,
              student_marked_at, confirmed_at, school_receipt_issued_at, rejected_at
            )
            VALUES (
              $1,$2,$3,NULL,$4,'PendingConfirmation',$5,$6,$7,$8,$9::jsonb,$10,
              NULL,NULL,NULL,NULL,$11,NULL,NULL,NULL
            )
          `,
          [
            paymentId,
            invoice.id,
            req.user.id,
            Number(invoice.amount_kobo),
            confirmationCode,
            paymentMethod,
            transactionReference,
            paidForLabel,
            JSON.stringify(receiptMedia),
            normalizeOptionalText(req.body.notes),
            nowIso(),
          ]
        );

        await client.query(
          `
            UPDATE sf_fee_invoices
            SET status = 'PendingConfirmation', updated_at = $1
            WHERE id = $2
          `,
          [nowIso(), invoice.id]
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }

      const schoolUserIds = await fetchSchoolScopeUserIds(
        pool,
        invoice.school_id,
        req.user.id
      );
      const notificationRecipients = Array.from(
        new Set(
          [...schoolUserIds, invoice.issued_by_user_id].filter(
            (userId) => userId && userId !== req.user.id
          )
        )
      );
      safeNotify(notificationRecipients, {
        actorUserId: req.user.id,
        type: "fee_receipt_uploaded",
        title: "Student uploaded payment receipt",
        body: `${req.user.name || "Student"} submitted payment proof for "${paidForLabel}".`,
        entityType: "fee_payment",
        entityId: paymentId,
      });
      safeAudit({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        eventType: "fees.payment_submitted",
        status: "success",
        entityType: "fee_payment",
        entityId: paymentId,
        summary: "Student submitted fee payment evidence for confirmation.",
        requestMethod: req.method,
        requestPath: req.originalUrl || req.path,
        requestIp:
          normalizeText(req.headers["x-forwarded-for"]).split(",")[0] ||
          normalizeText(req.ip || req.socket?.remoteAddress || ""),
        metadata: {
          invoiceId: invoice.id,
          paidForLabel,
          paymentMethod,
          receiptMediaCount: receiptMedia.length,
        },
      });

      return res.status(201).json({
        id: paymentId,
        invoiceId: invoice.id,
        amountKobo: Number(invoice.amount_kobo),
        amountNaira: koboToNaira(invoice.amount_kobo),
        paidForLabel,
        paymentMethod,
        transactionReference,
        receiptMedia,
        status: "PendingConfirmation",
        confirmationCode,
        message:
          "Payment proof submitted. School will verify and issue official receipt after confirmation.",
      });
    })
  );

  app.post(
    "/fees/invoices/:id/checkout",
    auth,
    requireRole([ROLE.STUDENT]),
    asyncRoute(async (req, res) => {
      const invoiceId = normalizeText(req.params.id);
      const invoice = await fetchInvoiceById(pool, invoiceId);
      if (!invoice) return res.status(404).json({ error: "Invoice not found" });
      if (invoice.student_id !== req.user.id) {
        return res.status(403).json({ error: "Invoice is outside your scope" });
      }
      if (invoice.status === "Paid") {
        return res.status(409).json({ error: "Invoice is already paid" });
      }
      if (!onlineCheckoutReady) {
        return res.status(400).json({
          error:
            "Online checkout is not configured yet. Use transfer/cash for now or ask an admin to connect the provider.",
        });
      }

      const requestedProvider = normalizeText(req.body.provider).toLowerCase();
      const selectedRail =
        (requestedProvider && availablePaymentRails[requestedProvider]) ||
        Object.values(availablePaymentRails)[0];
      if (!selectedRail) {
        return res.status(400).json({
          error:
            "Selected payment provider is not available. Choose another provider or use transfer/cash.",
        });
      }

      const existingCheckout = await pool.query(
        `
          SELECT id
          FROM sf_fee_payments
          WHERE invoice_id = $1 AND status = 'CheckoutPending'
          ORDER BY created_at DESC
          LIMIT 1
        `,
        [invoice.id]
      );

      if (existingCheckout.rows[0]) {
        const paymentRow = (
          await pool.query(
            `
              SELECT
                p.*,
                i.title AS invoice_title,
                i.student_id,
                i.school_id,
                i.issued_by_user_id,
                student.name AS student_name,
                school.name AS school_name
              FROM sf_fee_payments p
              JOIN sf_fee_invoices i ON i.id = p.invoice_id
              JOIN sf_users student ON student.id = i.student_id
              JOIN sf_schools school ON school.id = i.school_id
              WHERE p.id = $1
              LIMIT 1
            `,
            [existingCheckout.rows[0].id]
          )
        ).rows[0];
        return res.json({
          payment: mapPaymentRow(paymentRow, req.user),
          message: "Existing checkout resumed. Complete payment to finish.",
        });
      }

      const paidForLabel =
        normalizeOptionalText(req.body.paidForLabel) || invoice.title;
      const notes = normalizeOptionalText(req.body.notes);
      const paymentId = makeId();
      const reference = `SF-FEE-${String(invoice.id).slice(0, 8)}-${Date.now()}-${makeCode(4)}`;

      const initialized = await selectedRail.initializeFeePayment({
        reference,
        amountKobo: Number(invoice.amount_kobo),
        email: req.user.email,
        metadata: {
          invoiceId: invoice.id,
          paymentId,
          studentId: req.user.id,
          studentName: req.user.name || req.user.email,
          userMobile: req.user.phone || "",
        },
      });

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(
          `
            INSERT INTO sf_fee_payments (
              id, invoice_id, payer_user_id, receiver_user_id, amount_kobo,
              status, confirmation_code, payment_method, transaction_reference,
              paid_for_label, receipt_media, notes, payment_provider,
              provider_reference, checkout_url, access_code,
              student_marked_at, confirmed_at, school_receipt_issued_at,
              rejected_at, created_at, updated_at
            )
            VALUES ($1,$2,$3,NULL,$4,'CheckoutPending',$5,'on_platform',NULL,$6,'[]'::jsonb,$7,$8,$9,$10,$11,$12,NULL,NULL,NULL,$13,$13)
          `,
          [
            paymentId,
            invoice.id,
            req.user.id,
            Number(invoice.amount_kobo),
            makeCode(6),
            paidForLabel,
            notes,
            initialized.provider,
            initialized.reference,
            initialized.authorizationUrl,
            initialized.accessCode,
            nowIso(),
          ]
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }

      const paymentRow = (
        await pool.query(
          `
            SELECT
              p.*,
              i.title AS invoice_title,
              i.student_id,
              i.school_id,
              i.issued_by_user_id,
              student.name AS student_name,
              school.name AS school_name
            FROM sf_fee_payments p
            JOIN sf_fee_invoices i ON i.id = p.invoice_id
            JOIN sf_users student ON student.id = i.student_id
            JOIN sf_schools school ON school.id = i.school_id
            WHERE p.id = $1
            LIMIT 1
          `,
          [paymentId]
        )
      ).rows[0];

      safeAudit({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        eventType: "fees.checkout_initialized",
        status: "success",
        entityType: "fee_payment",
        entityId: paymentId,
        summary: "Student initialized an online fee checkout.",
        requestMethod: req.method,
        requestPath: req.originalUrl || req.path,
        requestIp:
          normalizeText(req.headers["x-forwarded-for"]).split(",")[0] ||
          normalizeText(req.ip || req.socket?.remoteAddress || ""),
        metadata: {
          invoiceId: invoice.id,
          paidForLabel,
          provider: initialized.provider,
          providerReference: initialized.reference,
        },
      });

      return res.status(201).json({
        payment: mapPaymentRow(paymentRow, req.user),
        message:
          "Online checkout opened. Complete payment, then verify it in StudyFlow.",
      });
    })
  );

  app.post(
    "/fees/payments/:id/confirm",
    auth,
    requireRole([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const paymentId = normalizeText(req.params.id);
      const code = normalizeOptionalText(req.body.confirmationCode);
      const schoolReceiptNote = normalizeOptionalText(req.body.schoolReceiptNote);

      const result = await pool.query(
        `
          SELECT
            p.*,
            i.student_id,
            i.school_id,
            school.state_name AS school_state_name
          FROM sf_fee_payments p
          JOIN sf_fee_invoices i ON i.id = p.invoice_id
          JOIN sf_schools school ON school.id = i.school_id
          WHERE p.id = $1
          LIMIT 1
        `,
        [paymentId]
      );
      const payment = result.rows[0];
      if (!payment) return res.status(404).json({ error: "Payment record not found" });
      if (payment.status !== "PendingConfirmation") {
        return res.status(409).json({ error: "Payment confirmation is already closed" });
      }

      if (code && payment.confirmation_code !== code) {
        return res.status(400).json({ error: "Invalid confirmation code" });
      }

      const school = {
        id: payment.school_id,
        state_name: payment.school_state_name,
      };
      if (!actorCanAccessSchool(req.user, school)) {
        return res.status(403).json({ error: "Payment is outside your scope" });
      }

      const client = await pool.connect();
      const receiptNo = `SF-REC-${new Date()
        .toISOString()
        .slice(0, 10)
        .replace(/-/g, "")}-${makeCode(6)}`;
      try {
        await client.query("BEGIN");
        await client.query(
          `
            UPDATE sf_fee_payments
            SET
              status = 'Confirmed',
              receiver_user_id = $1,
              confirmed_at = $2,
              school_receipt_no = $3,
              school_receipt_note = $4,
              school_receipt_issued_at = $5,
              updated_at = $6
            WHERE id = $7
          `,
          [req.user.id, nowIso(), receiptNo, schoolReceiptNote, nowIso(), nowIso(), payment.id]
        );

        await client.query(
          `
            UPDATE sf_fee_invoices
            SET
              status = 'Paid',
              paid_at = $1,
              updated_at = $2
            WHERE id = $3
          `,
          [nowIso(), nowIso(), payment.invoice_id]
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }

      const invoice = await fetchInvoiceById(pool, payment.invoice_id);
      safeNotify(
        [payment.student_id].filter((userId) => userId && userId !== req.user.id),
        {
          actorUserId: req.user.id,
          type: "fee_payment_confirmed",
          title: "School fee payment confirmed",
          body: `Your payment was confirmed. Receipt No: ${receiptNo}.`,
          entityType: "fee_payment",
          entityId: payment.id,
        }
      );
      safeAudit({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        eventType: "fees.payment_confirmed",
        status: "success",
        entityType: "fee_payment",
        entityId: payment.id,
        summary: "School confirmed a student fee payment and issued receipt.",
        requestMethod: req.method,
        requestPath: req.originalUrl || req.path,
        requestIp:
          normalizeText(req.headers["x-forwarded-for"]).split(",")[0] ||
          normalizeText(req.ip || req.socket?.remoteAddress || ""),
        metadata: {
          invoiceId: payment.invoice_id,
          receiptNo,
        },
      });
      return res.json({
        ok: true,
        invoice: mapInvoiceRow(invoice),
        receipt: {
          receiptNo,
          issuedAt: nowIso(),
          note: schoolReceiptNote || "",
        },
        message:
          "Payment confirmed and school receipt issued.",
      });
    })
  );

  app.post(
    "/fees/payments/:id/reconcile",
    auth,
    requireRole([ROLE.STUDENT]),
    asyncRoute(async (req, res) => {
      const paymentId = normalizeText(req.params.id);
      const result = await pool.query(
        `
          SELECT
            p.*,
            i.title AS invoice_title,
            i.student_id,
            i.school_id,
            i.issued_by_user_id,
            i.amount_kobo AS invoice_amount_kobo,
            school.state_name AS school_state_name
          FROM sf_fee_payments p
          JOIN sf_fee_invoices i ON i.id = p.invoice_id
          JOIN sf_schools school ON school.id = i.school_id
          WHERE p.id = $1
          LIMIT 1
        `,
        [paymentId]
      );
      const payment = result.rows[0];
      if (!payment) return res.status(404).json({ error: "Payment record not found" });
      if (payment.student_id !== req.user.id) {
        return res.status(403).json({ error: "Payment is outside your scope" });
      }
      if (payment.status === "Confirmed") {
        const invoice = await fetchInvoiceById(pool, payment.invoice_id);
        return res.json({
          ok: true,
          payment: mapPaymentRow(payment, req.user),
          invoice: mapInvoiceRow(invoice),
          message: "Payment is already confirmed.",
        });
      }
      if (payment.status !== "CheckoutPending") {
        return res
          .status(409)
          .json({ error: "Payment reconciliation is not available for this record" });
      }
      const reconcileRail =
        availablePaymentRails[payment.payment_provider] ||
        Object.values(availablePaymentRails)[0];
      if (!reconcileRail) {
        return res.status(400).json({
          error:
            "Online checkout is not configured. Ask an admin to connect the payment provider.",
        });
      }

      const verification = await reconcileRail.verifyFeePayment({
        reference: payment.provider_reference,
      });

      if (verification.transactionStatus !== "success") {
        return res.json({
          ok: false,
          payment: mapPaymentRow(payment, req.user),
          providerStatus: verification.transactionStatus,
          message: `Provider payment status: ${verification.transactionStatus}.`,
        });
      }

      if (verification.amountKobo !== Number(payment.amount_kobo)) {
        return res.json({
          ok: false,
          payment: mapPaymentRow(payment, req.user),
          message:
            "Provider amount does not match invoice. Contact support before retrying.",
        });
      }

      const { invoice, receipt } = await confirmFeePaymentOnline(
        payment,
        payment,
        {
          actorUserId: req.user.id,
          actorRole: req.user.role,
          via: "reconcile",
        }
      );

      const updatedPayment = (
        await pool.query(
          `
            SELECT
              p.*,
              i.title AS invoice_title,
              i.student_id,
              i.school_id,
              i.issued_by_user_id,
              student.name AS student_name,
              school.name AS school_name
            FROM sf_fee_payments p
            JOIN sf_fee_invoices i ON i.id = p.invoice_id
            JOIN sf_users student ON student.id = i.student_id
            JOIN sf_schools school ON school.id = i.school_id
            WHERE p.id = $1
            LIMIT 1
          `,
          [paymentId]
        )
      ).rows[0];

      return res.json({
        ok: true,
        payment: mapPaymentRow(updatedPayment, req.user),
        invoice,
        receipt,
        message: "Payment verified and school receipt issued.",
      });
    })
  );

  app.post(
    "/fees/payment-provider/webhook",
    asyncRoute(async (req, res) => {
      if (!onlineCheckoutReady) {
        return res
          .status(503)
          .json({ error: "Online checkout provider is not configured" });
      }

      const rawBody = Buffer.isBuffer(req.body)
        ? req.body.toString("utf8")
        : typeof req.body === "string"
        ? req.body
        : "";

      const paystackSignature = normalizeText(req.headers["x-paystack-signature"] || "");
      const opaySignature = normalizeText(req.headers["signature"] || req.headers["x-opay-signature"] || "");

      let matchedRail = null;
      let event = null;

      for (const rail of Object.values(availablePaymentRails)) {
        if (paystackSignature && rail.verifyWebhookSignature({ signature: paystackSignature, rawBody })) {
          matchedRail = rail;
          event = rail.parseWebhookEvent(rawBody);
          break;
        }
        if (opaySignature && rail.verifyWebhookSignature({ signature: opaySignature, rawBody })) {
          matchedRail = rail;
          event = rail.parseWebhookEvent(rawBody);
          break;
        }
      }

      if (!matchedRail || !event || event.eventType !== "charge.success") {
        return res.json({ ok: true, outcome: "ignored" });
      }

      const verification = event.verification;
      if (!verification.reference) {
        return res.json({ ok: true, outcome: "missing_reference" });
      }

      const result = await pool.query(
        `
          SELECT
            p.*,
            i.title AS invoice_title,
            i.student_id,
            i.school_id,
            i.issued_by_user_id,
            i.amount_kobo AS invoice_amount_kobo,
            school.state_name AS school_state_name
          FROM sf_fee_payments p
          JOIN sf_fee_invoices i ON i.id = p.invoice_id
          JOIN sf_schools school ON school.id = i.school_id
          WHERE p.provider_reference = $1
          LIMIT 1
        `,
        [verification.reference]
      );
      const payment = result.rows[0];
      if (!payment) {
        return res.json({ ok: true, outcome: "not_found" });
      }
      if (payment.status === "Confirmed") {
        return res.json({ ok: true, outcome: "confirmed", alreadyProcessed: true });
      }
      if (payment.status !== "CheckoutPending") {
        return res.json({ ok: true, outcome: "not_checkout_pending" });
      }
      if (verification.amountKobo !== Number(payment.amount_kobo)) {
        return res.json({ ok: true, outcome: "amount_mismatch" });
      }

      await confirmFeePaymentOnline(payment, payment, {
        actorUserId: payment.payer_user_id,
        actorRole: "student",
        via: "webhook",
      });

      return res.json({ ok: true, outcome: "confirmed" });
    })
  );

  app.get(
    "/fees/payments/:id/receipt.pdf",
    auth,
    requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const paymentId = normalizeText(req.params.id);
      const result = await pool.query(
        `
          SELECT
            p.*,
            i.title AS invoice_title,
            i.student_id,
            i.school_id,
            i.issued_by_user_id,
            student.name AS student_name,
            school.name AS school_name,
            school.state_name AS school_state_name
          FROM sf_fee_payments p
          JOIN sf_fee_invoices i ON i.id = p.invoice_id
          JOIN sf_users student ON student.id = i.student_id
          JOIN sf_schools school ON school.id = i.school_id
          WHERE p.id = $1
          LIMIT 1
        `,
        [paymentId]
      );
      const row = result.rows[0];
      if (!row) return res.status(404).json({ error: "Payment not found" });

      const isStudent = req.user.role === ROLE.STUDENT;
      const canManageFees =
        req.user.role === ROLE.SCHOOL ||
        req.user.role === ROLE.STATE ||
        req.user.role === ROLE.FEDERAL;
      if (isStudent && row.student_id !== req.user.id) {
        return res.status(403).json({ error: "Payment is outside your scope" });
      }
      if (canManageFees && row.school_id !== req.user.school_id && req.user.role !== ROLE.STATE && req.user.role !== ROLE.FEDERAL) {
        return res.status(403).json({ error: "Payment is outside your scope" });
      }

      const payment = mapPaymentRow(row, req.user);
      const pdf = await generateFeeReceipt(payment, { name: row.school_name });

      res.setHeader("Content-Type", "application/pdf");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="studyflow-receipt-${payment.schoolReceiptNo || payment.id}.pdf"`
      );
      return res.send(pdf);
    })
  );

  app.get(
    "/fees/payments/by-reference",
    auth,
    requireRole([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const reference = normalizeOptionalText(req.query.reference);
      if (!reference) {
        return res.status(400).json({ error: "reference query parameter is required" });
      }
      const actor = req.user;
      const params = [reference.toLowerCase()];
      const clauses = ["LOWER(p.transaction_reference) = $1"];

      if (actor.role === ROLE.SCHOOL) {
        if (!actor.school_id) return res.json([]);
        params.push(actor.school_id);
        clauses.push(`i.school_id = $${params.length}`);
      } else if (actor.role === ROLE.STATE) {
        if (!actor.state_name) return res.json([]);
        params.push(actor.state_name.toLowerCase());
        clauses.push(`LOWER(school.state_name) = $${params.length}`);
      }

      const result = await pool.query(
        `
          SELECT
            p.*,
            i.title AS invoice_title,
            i.student_id,
            i.school_id,
            i.amount_kobo AS invoice_amount_kobo,
            i.issued_by_user_id,
            student.name AS student_name,
            school.name AS school_name,
            school.state_name AS school_state_name
          FROM sf_fee_payments p
          JOIN sf_fee_invoices i ON i.id = p.invoice_id
          JOIN sf_users student ON student.id = i.student_id
          JOIN sf_schools school ON school.id = i.school_id
          WHERE ${clauses.join(" AND ")}
          ORDER BY p.created_at DESC
          LIMIT 50
        `,
        params
      );

      return res.json(result.rows.map((row) => mapPaymentRow(row, actor)));
    })
  );

  app.post(
    "/fees/payments/bulk-confirm-by-reference",
    auth,
    requireRole([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const reference = normalizeOptionalText(req.body.reference);
      if (!reference) {
        return res.status(400).json({ error: "reference is required" });
      }
      const actor = req.user;
      const params = [reference.toLowerCase(), "PendingConfirmation"];
      const clauses = [
        "LOWER(p.transaction_reference) = $1",
        "p.status = $2",
      ];

      if (actor.role === ROLE.SCHOOL) {
        if (!actor.school_id) return res.json({ confirmed: 0, payments: [] });
        params.push(actor.school_id);
        clauses.push(`i.school_id = $${params.length}`);
      } else if (actor.role === ROLE.STATE) {
        if (!actor.state_name) return res.json({ confirmed: 0, payments: [] });
        params.push(actor.state_name.toLowerCase());
        clauses.push(`LOWER(school.state_name) = $${params.length}`);
      }

      const result = await pool.query(
        `
          SELECT
            p.*,
            i.student_id,
            i.school_id,
            i.amount_kobo AS invoice_amount_kobo,
            school.state_name AS school_state_name
          FROM sf_fee_payments p
          JOIN sf_fee_invoices i ON i.id = p.invoice_id
          JOIN sf_schools school ON school.id = i.school_id
          WHERE ${clauses.join(" AND ")}
          ORDER BY p.created_at ASC
          LIMIT 100
        `,
        params
      );

      const client = await pool.connect();
      const confirmed = [];
      try {
        await client.query("BEGIN");
        for (const payment of result.rows) {
          // Only auto-confirm if the payment amount exactly matches the invoice amount.
          if (Number(payment.amount_kobo) !== Number(payment.invoice_amount_kobo)) {
            continue;
          }

          const school = { id: payment.school_id, state_name: payment.school_state_name };
          if (!actorCanAccessSchool(actor, school)) {
            continue;
          }

          const receiptNo = `SF-REC-${new Date()
            .toISOString()
            .slice(0, 10)
            .replace(/-/g, "")}-${makeCode(6)}`;

          await client.query(
            `
              UPDATE sf_fee_payments
              SET status = 'Confirmed', receiver_user_id = $1, confirmed_at = $2,
                  school_receipt_no = $3, school_receipt_issued_at = $4, updated_at = $5
              WHERE id = $6
            `,
            [actor.id, nowIso(), receiptNo, nowIso(), nowIso(), payment.id]
          );

          await client.query(
            `
              UPDATE sf_fee_invoices
              SET status = 'Paid', paid_at = $1, updated_at = $2
              WHERE id = $3
            `,
            [nowIso(), nowIso(), payment.invoice_id]
          );

          safeNotify([payment.student_id].filter(Boolean), {
            actorUserId: actor.id,
            type: "fee_payment_confirmed",
            title: "School fee payment confirmed",
            body: `Your payment with reference ${payment.transaction_reference || reference} was confirmed. Receipt No: ${receiptNo}.`,
            entityType: "fee_payment",
            entityId: payment.id,
          });

          confirmed.push({
            id: payment.id,
            invoiceId: payment.invoice_id,
            receiptNo,
            amountNaira: Number(payment.amount_kobo) / 100,
          });
        }
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }

      return res.json({ confirmed: confirmed.length, payments: confirmed });
    })
  );

  app.get(
    "/fees/revenue-summary",
    auth,
    requireRole([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const actor = req.user;
      const params = [];
      const clauses = ["1=1"];

      if (actor.role === ROLE.SCHOOL) {
        if (!actor.school_id) return res.json(buildEmptyRevenueSummary());
        params.push(actor.school_id);
        clauses.push(`i.school_id = $${params.length}`);
      } else if (actor.role === ROLE.STATE) {
        if (!actor.state_name) return res.json(buildEmptyRevenueSummary());
        params.push(actor.state_name.toLowerCase());
        clauses.push(`LOWER(s.state_name) = $${params.length}`);
      }

      const startDate = normalizeOptionalText(req.query.startDate);
      const endDate = normalizeOptionalText(req.query.endDate);
      if (startDate) {
        params.push(startDate);
        clauses.push(`DATE(i.created_at) >= $${params.length}`);
      }
      if (endDate) {
        params.push(endDate);
        clauses.push(`DATE(i.created_at) <= $${params.length}`);
      }

      const baseWhere = clauses.join(" AND ");

      // Invoice totals
      const invoiceResult = await pool.query(
        `
          SELECT
            COUNT(*) FILTER (WHERE 1=1) AS total_invoices,
            COALESCE(SUM(i.amount_kobo), 0) AS total_invoiced_kobo,
            COALESCE(SUM(i.amount_kobo) FILTER (WHERE i.status IN ('Unpaid', 'PendingConfirmation')), 0) AS outstanding_kobo,
            COALESCE(SUM(i.amount_kobo) FILTER (WHERE i.status = 'Paid'), 0) AS paid_kobo,
            COALESCE(SUM(i.amount_kobo) FILTER (WHERE i.status IN ('Unpaid', 'PendingConfirmation') AND i.due_at < NOW()), 0) AS overdue_kobo,
            COUNT(*) FILTER (WHERE i.status IN ('Unpaid', 'PendingConfirmation') AND i.due_at < NOW()) AS overdue_invoices
          FROM sf_fee_invoices i
          JOIN sf_schools s ON s.id = i.school_id
          WHERE ${baseWhere}
        `,
        params
      );

      // Payment method breakdown for confirmed payments
      const methodResult = await pool.query(
        `
          SELECT
            COALESCE(NULLIF(p.payment_method, ''), 'unknown') AS method,
            COALESCE(SUM(p.amount_kobo), 0) AS amount_kobo,
            COUNT(*) AS payment_count
          FROM sf_fee_payments p
          JOIN sf_fee_invoices i ON i.id = p.invoice_id
          JOIN sf_schools s ON s.id = i.school_id
          WHERE ${baseWhere}
            AND p.status IN ('Confirmed', 'Paid')
          GROUP BY COALESCE(NULLIF(p.payment_method, ''), 'unknown')
          ORDER BY amount_kobo DESC
        `,
        params
      );

      // Monthly trend (invoices issued vs collected)
      const trendResult = await pool.query(
        `
          SELECT
            TO_CHAR(DATE_TRUNC('month', i.created_at), 'YYYY-MM') AS month,
            COALESCE(SUM(i.amount_kobo), 0) AS invoiced_kobo,
            COALESCE(SUM(p.amount_kobo) FILTER (WHERE p.status IN ('Confirmed', 'Paid')), 0) AS collected_kobo
          FROM sf_fee_invoices i
          LEFT JOIN sf_fee_payments p ON p.invoice_id = i.id AND p.status IN ('Confirmed', 'Paid')
          JOIN sf_schools s ON s.id = i.school_id
          WHERE ${baseWhere}
          GROUP BY DATE_TRUNC('month', i.created_at)
          ORDER BY DATE_TRUNC('month', i.created_at) DESC
          LIMIT 12
        `,
        params
      );

      // Recent confirmed payments
      const recentResult = await pool.query(
        `
          SELECT
            p.id,
            p.amount_kobo,
            p.payment_method,
            p.payment_provider,
            p.status,
            p.created_at,
            i.title AS invoice_title,
            student.name AS student_name
          FROM sf_fee_payments p
          JOIN sf_fee_invoices i ON i.id = p.invoice_id
          JOIN sf_users student ON student.id = i.student_id
          JOIN sf_schools s ON s.id = i.school_id
          WHERE ${baseWhere}
            AND p.status IN ('Confirmed', 'Paid')
          ORDER BY p.created_at DESC
          LIMIT 10
        `,
        params
      );

      const inv = invoiceResult.rows[0] || {};
      return res.json({
        period: { startDate: startDate || null, endDate: endDate || null },
        totals: {
          totalInvoicedNaira: Number(inv.total_invoiced_kobo || 0) / 100,
          totalPaidNaira: Number(inv.paid_kobo || 0) / 100,
          totalOutstandingNaira: Number(inv.outstanding_kobo || 0) / 100,
          totalOverdueNaira: Number(inv.overdue_kobo || 0) / 100,
          totalInvoices: Number(inv.total_invoices || 0),
          overdueInvoices: Number(inv.overdue_invoices || 0),
          collectionRate: Number(inv.total_invoiced_kobo || 0) > 0
            ? Math.round((Number(inv.paid_kobo || 0) / Number(inv.total_invoiced_kobo || 0)) * 100)
            : 0,
        },
        byMethod: methodResult.rows.map((row) => ({
          method: row.method,
          amountNaira: Number(row.amount_kobo || 0) / 100,
          paymentCount: Number(row.payment_count || 0),
        })),
        monthlyTrend: trendResult.rows.map((row) => ({
          month: row.month,
          invoicedNaira: Number(row.invoiced_kobo || 0) / 100,
          collectedNaira: Number(row.collected_kobo || 0) / 100,
        })),
        recentPayments: recentResult.rows.map((row) => ({
          id: row.id,
          amountNaira: Number(row.amount_kobo || 0) / 100,
          method: row.payment_method,
          provider: row.payment_provider,
          status: row.status,
          createdAt: row.created_at,
          invoiceTitle: row.invoice_title,
          studentName: row.student_name,
        })),
      });
    })
  );

  function buildEmptyRevenueSummary() {
    return {
      period: { startDate: null, endDate: null },
      totals: {
        totalInvoicedNaira: 0,
        totalPaidNaira: 0,
        totalOutstandingNaira: 0,
        totalOverdueNaira: 0,
        totalInvoices: 0,
        overdueInvoices: 0,
        collectionRate: 0,
      },
      byMethod: [],
      monthlyTrend: [],
      recentPayments: [],
    };
  }

  app.post(
    "/fees/invoices/:id/send-sms-reminder",
    auth,
    requireRole([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const invoiceId = normalizeText(req.params.id);
      const result = await pool.query(
        `
          SELECT
            i.id,
            i.title,
            i.amount_kobo,
            i.due_at,
            i.status,
            i.student_id,
            i.school_id,
            student.name AS student_name,
            student.phone AS student_phone,
            school.name AS school_name
          FROM sf_fee_invoices i
          JOIN sf_users student ON student.id = i.student_id
          JOIN sf_schools school ON school.id = i.school_id
          WHERE i.id = $1
          LIMIT 1
        `,
        [invoiceId]
      );
      const invoice = result.rows[0];
      if (!invoice) return res.status(404).json({ error: "Invoice not found" });

      const school = { id: invoice.school_id, state_name: invoice.school_state_name };
      if (!actorCanAccessSchool(req.user, school)) {
        return res.status(403).json({ error: "Invoice is outside your scope" });
      }

      // Find linked parents.
      const parentsResult = await pool.query(
        `
          SELECT u.id, u.name, u.phone
          FROM sf_parent_student_links link
          JOIN sf_users u ON u.id = link.parent_user_id
          WHERE link.student_user_id = $1
        `,
        [invoice.student_id]
      );

      const recipients = [];
      for (const parent of parentsResult.rows) {
        if (parent.phone) recipients.push({ userId: parent.id, phone: parent.phone, name: parent.name });
      }
      if (invoice.student_phone) {
        recipients.push({ userId: invoice.student_id, phone: invoice.student_phone, name: invoice.student_name });
      }

      if (!recipients.length) {
        return res.status(400).json({ error: "No phone number found for the student or linked parents" });
      }

      const message = formatFeeReminder({
        studentName: invoice.student_name,
        invoiceTitle: invoice.title,
        amountNaira: Number(invoice.amount_kobo || 0) / 100,
        dueDate: invoice.due_at
          ? new Date(invoice.due_at).toLocaleDateString("en-NG", { dateStyle: "medium" })
          : "soon",
        schoolName: invoice.school_name,
      });

      const sent = [];
      const failed = [];
      for (const recipient of recipients) {
        try {
          const outcome = await sendSms({ to: recipient.phone, message });
          sent.push({ userId: recipient.userId, phone: recipient.phone, outcome });
        } catch (err) {
          failed.push({ userId: recipient.userId, phone: recipient.phone, error: err.message });
        }
      }

      return res.json({ ok: true, sent, failed, message });
    })
  );

  app.post(
    "/fees/defaulters/send-sms-reminders",
    auth,
    requireRole([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const actor = req.user;
      const params = [];
      const clauses = ["i.status IN ('Unpaid', 'PendingConfirmation')"];

      if (actor.role === ROLE.SCHOOL) {
        if (!actor.school_id) return res.json({ sent: 0, failed: 0, invoices: 0 });
        params.push(actor.school_id);
        clauses.push(`i.school_id = $${params.length}`);
      } else if (actor.role === ROLE.STATE) {
        if (!actor.state_name) return res.json({ sent: 0, failed: 0, invoices: 0 });
        params.push(actor.state_name.toLowerCase());
        clauses.push(`LOWER(school.state_name) = $${params.length}`);
      }

      const invoiceResult = await pool.query(
        `
          SELECT
            i.id,
            i.title,
            i.amount_kobo,
            i.due_at,
            i.student_id,
            student.name AS student_name,
            student.phone AS student_phone,
            school.name AS school_name
          FROM sf_fee_invoices i
          JOIN sf_users student ON student.id = i.student_id
          JOIN sf_schools school ON school.id = i.school_id
          WHERE ${clauses.join(" AND ")}
          ORDER BY i.due_at ASC NULLS LAST
          LIMIT 200
        `,
        params
      );

      let sentCount = 0;
      let failedCount = 0;

      for (const invoice of invoiceResult.rows) {
        const parentsResult = await pool.query(
          `
            SELECT u.id, u.phone
            FROM sf_parent_student_links link
            JOIN sf_users u ON u.id = link.parent_user_id
            WHERE link.student_user_id = $1 AND u.phone IS NOT NULL AND u.phone <> ''
          `,
          [invoice.student_id]
        );

        const phones = parentsResult.rows.map((p) => p.phone);
        if (invoice.student_phone) phones.push(invoice.student_phone);
        if (!phones.length) continue;

        const message = formatFeeReminder({
          studentName: invoice.student_name,
          invoiceTitle: invoice.title,
          amountNaira: Number(invoice.amount_kobo || 0) / 100,
          dueDate: invoice.due_at
            ? new Date(invoice.due_at).toLocaleDateString("en-NG", { dateStyle: "medium" })
            : "soon",
          schoolName: invoice.school_name,
        });

        for (const phone of phones) {
          try {
            await sendSms({ to: phone, message });
            sentCount += 1;
          } catch {
            failedCount += 1;
          }
        }
      }

      return res.json({ ok: true, sent: sentCount, failed: failedCount, invoices: invoiceResult.rows.length });
    })
  );

  app.get(
    "/fees/clearance-status",
    auth,
    requireRole([ROLE.STUDENT]),
    asyncRoute(async (req, res) => {
      const studentId = req.user.id;
      const schoolId = req.user.school_id;

      const schoolResult = await pool.query(
        "SELECT block_results_on_default FROM sf_schools WHERE id = $1 LIMIT 1",
        [schoolId]
      );
      const blockingEnabled = schoolResult.rows[0]?.block_results_on_default === true;

      const invoiceResult = await pool.query(
        `
          SELECT
            id,
            title,
            amount_kobo,
            due_at,
            status
          FROM sf_fee_invoices
          WHERE student_id = $1
            AND status IN ('Unpaid', 'PendingConfirmation')
            AND (NOT $2 OR due_at < NOW())
          ORDER BY due_at ASC NULLS LAST
        `,
        [studentId, !blockingEnabled]
      );

      const blockingInvoices = invoiceResult.rows.map((row) => ({
        id: row.id,
        title: row.title,
        amountNaira: Number(row.amount_kobo || 0) / 100,
        dueAt: row.due_at,
        status: row.status,
      }));

      const cleared = blockingInvoices.length === 0;

      return res.json({
        cleared,
        blockingEnabled,
        blockingInvoices,
        message: cleared
          ? "Your fee clearance is up to date."
          : "Fee clearance is required to view report cards and exam results.",
      });
    })
  );

  app.patch(
    "/schools/:id/settings",
    auth,
    requireRole([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const schoolId = normalizeText(req.params.id);
      const school = await pool.query("SELECT id, state_name FROM sf_schools WHERE id = $1 LIMIT 1", [schoolId]);
      if (!school.rows.length) return res.status(404).json({ error: "School not found" });
      if (!actorCanAccessSchool(req.user, school.rows[0])) {
        return res.status(403).json({ error: "School is outside your scope" });
      }

      const blockResultsOnDefault = req.body.blockResultsOnDefault === true;
      await pool.query(
        "UPDATE sf_schools SET block_results_on_default = $1, updated_at = $2 WHERE id = $3",
        [blockResultsOnDefault, nowIso(), schoolId]
      );

      return res.json({ ok: true, schoolId, blockResultsOnDefault });
    })
  );

  app.get(
    "/fees/payments",
    auth,
    requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const actor = req.user;
      const params = [];
      const clauses = ["1=1"];

      if (actor.role === ROLE.STUDENT) {
        params.push(actor.id);
        clauses.push(`p.payer_user_id = $${params.length}`);
      } else if (actor.role === ROLE.SCHOOL) {
        if (!actor.school_id) return res.json([]);
        params.push(actor.school_id);
        clauses.push(`i.school_id = $${params.length}`);
      } else if (actor.role === ROLE.STATE) {
        if (!actor.state_name) return res.json([]);
        params.push(actor.state_name.toLowerCase());
        clauses.push(`LOWER(s.state_name) = $${params.length}`);
      }

      const status = normalizeOptionalText(req.query.status);
      if (status) {
        params.push(status);
        clauses.push(`p.status = $${params.length}`);
      }

      const result = await pool.query(
        `
          SELECT
            p.*,
            i.title AS invoice_title,
            i.school_id,
            i.student_id,
            student.name AS student_name,
            school.name AS school_name,
            school.state_name
          FROM sf_fee_payments p
          JOIN sf_fee_invoices i ON i.id = p.invoice_id
          JOIN sf_users student ON student.id = i.student_id
          JOIN sf_schools school ON school.id = i.school_id
          WHERE ${clauses.join(" AND ")}
          ORDER BY p.created_at DESC
          LIMIT 1000
        `,
        params
      );

      return res.json(result.rows.map((row) => mapPaymentRow(row, actor)));
    })
  );

  app.get(
    "/fees/defaulters",
    auth,
    requireRole([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const actor = req.user;
      const params = [];
      const clauses = ["i.status IN ('Unpaid', 'PendingConfirmation')"];

      if (actor.role === ROLE.SCHOOL) {
        if (!actor.school_id) return res.json({ defaulters: [], summary: {} });
        params.push(actor.school_id);
        clauses.push(`i.school_id = $${params.length}`);
      } else if (actor.role === ROLE.STATE) {
        if (!actor.state_name) return res.json({ defaulters: [], summary: {} });
        params.push(actor.state_name.toLowerCase());
        clauses.push(`LOWER(school.state_name) = $${params.length}`);
      }

      const result = await pool.query(
        `
          SELECT
            i.id AS invoice_id,
            i.title,
            i.amount_kobo,
            i.due_at,
            i.status,
            i.student_id,
            student.name AS student_name,
            student.email AS student_email,
            student.phone AS student_phone,
            school.id AS school_id,
            school.name AS school_name
          FROM sf_fee_invoices i
          JOIN sf_users student ON student.id = i.student_id
          JOIN sf_schools school ON school.id = i.school_id
          WHERE ${clauses.join(" AND ")}
          ORDER BY i.due_at ASC NULLS LAST, student.name ASC
          LIMIT 1000
        `,
        params
      );

      const now = new Date();
      const rows = result.rows.map((row) => ({
        invoiceId: row.invoice_id,
        title: row.title,
        amountNaira: Number(row.amount_kobo || 0) / 100,
        dueAt: row.due_at,
        status: row.status,
        isOverdue: row.due_at ? new Date(row.due_at) < now : false,
        studentId: row.student_id,
        studentName: row.student_name,
        studentEmail: row.student_email,
        studentPhone: row.student_phone,
        schoolId: row.school_id,
        schoolName: row.school_name,
      }));

      const byStudent = new Map();
      let totalOutstandingKobo = 0;
      let overdueCount = 0;

      for (const row of rows) {
        totalOutstandingKobo += row.amountNaira * 100;
        if (row.isOverdue) overdueCount += 1;
        const existing = byStudent.get(row.studentId);
        if (!existing) {
          byStudent.set(row.studentId, {
            studentId: row.studentId,
            studentName: row.studentName,
            studentEmail: row.studentEmail,
            studentPhone: row.studentPhone,
            schoolId: row.schoolId,
            schoolName: row.schoolName,
            invoices: [row],
            totalOutstandingNaira: row.amountNaira,
            overdueInvoiceCount: row.isOverdue ? 1 : 0,
          });
        } else {
          existing.invoices.push(row);
          existing.totalOutstandingNaira += row.amountNaira;
          if (row.isOverdue) existing.overdueInvoiceCount += 1;
        }
      }

      const defaulters = Array.from(byStudent.values()).sort(
        (a, b) => b.totalOutstandingNaira - a.totalOutstandingNaira
      );

      return res.json({
        defaulters,
        summary: {
          totalDefaulters: defaulters.length,
          totalOutstandingInvoices: rows.length,
          totalOutstandingNaira: totalOutstandingKobo / 100,
          overdueInvoiceCount: overdueCount,
        },
      });
    })
  );

  app.put(
    "/market/products/:id",
    auth,
    requireRole([ROLE.STUDENT, ROLE.SCHOOL]),
    asyncRoute(async (req, res) => {
      const product = await fetchProductById(pool, normalizeText(req.params.id));
      if (!product) return res.status(404).json({ error: "Product not found" });
      if (product.seller_user_id !== req.user.id) {
        return res.status(403).json({ error: "Product is outside your scope" });
      }

      const has = (key) => Object.prototype.hasOwnProperty.call(req.body, key);
      const title = has("title") ? normalizeText(req.body.title) : product.title;
      if (!title) return res.status(400).json({ error: "Title is required" });

      const description = has("description")
        ? normalizeOptionalText(req.body.description)
        : product.description;
      const mediaUrls = has("mediaUrls")
        ? normalizeMediaItems(req.body.mediaUrls, 12)
        : normalizeMediaItems(safeJsonParse(product.media_urls, []), 12);
      const condition = has("condition")
        ? normalizeCondition(req.body.condition)
        : product.condition;
      const quantity = has("quantity")
        ? normalizeInt(req.body.quantity, product.quantity_available, 0, 10000)
        : Number(product.quantity_available);
      const priceKobo = has("priceKobo") || has("priceNaira")
        ? toKobo({
            amountKobo: has("priceKobo") ? req.body.priceKobo : undefined,
            amountNaira: has("priceNaira") ? req.body.priceNaira : undefined,
          })
        : Number(product.price_kobo);

      if (!priceKobo) {
        return res.status(400).json({ error: "A valid price is required" });
      }

      let categoryId = has("categoryId")
        ? normalizeOptionalText(req.body.categoryId)
        : product.category_id;
      let customCategoryName = has("customCategoryName")
        ? normalizeOptionalText(req.body.customCategoryName)
        : product.custom_category_name;
      if (customCategoryName && customCategoryName.length > 120) {
        return res
          .status(400)
          .json({ error: "Custom category name must be 120 characters or less" });
      }
      if (categoryId && customCategoryName) {
        return res.status(400).json({
          error: "Use either a standardized category or a custom category, not both",
        });
      }
      if (categoryId) {
        const categoryLookup = await pool.query(
          `SELECT * FROM sf_market_categories WHERE id = $1 LIMIT 1`,
          [categoryId]
        );
        const category = categoryLookup.rows[0];
        if (!category) return res.status(404).json({ error: "Category not found" });
        if (category.status !== "approved") {
          return res.status(400).json({ error: "Category is not approved yet" });
        }
        if (category.listing_type !== product.listing_type) {
          return res.status(400).json({ error: "Category does not match listing type" });
        }
        if (
          category.school_id &&
          String(category.school_id) !== String(req.user.school_id || "")
        ) {
          return res.status(403).json({ error: "Category is outside your school scope" });
        }
      }

      const isActive = has("isActive")
        ? normalizeBoolean(req.body.isActive, Boolean(product.is_active))
        : Boolean(product.is_active);

      await pool.query(
        `
          UPDATE sf_market_products
          SET
            title = $1,
            description = $2,
            media_urls = $3::jsonb,
            category_id = $4,
            custom_category_name = $5,
            condition = $6,
            price_kobo = $7,
            quantity_available = $8,
            is_active = $9,
            updated_at = $10
          WHERE id = $11
        `,
        [
          title.slice(0, 240),
          description,
          JSON.stringify(mediaUrls),
          categoryId,
          customCategoryName,
          condition,
          priceKobo,
          quantity,
          isActive,
          nowIso(),
          product.id,
        ]
      );

      const updated = await fetchProductById(pool, product.id);
      safeNotify(
        [product.seller_user_id].filter((userId) => userId && userId !== req.user.id),
        {
          actorUserId: req.user.id,
          type: "market_listing_updated",
          title: "Marketplace listing updated",
          body: "Your listing details were updated successfully.",
          entityType: "market_product",
          entityId: product.id,
        }
      );
      return res.json(mapProductRow(updated));
    })
  );

  app.post(
    "/market/products/:id/report",
    auth,
    requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const product = await fetchProductById(pool, normalizeText(req.params.id));
      if (!product) return res.status(404).json({ error: "Product not found" });
      if (product.seller_user_id === req.user.id) {
        return res.status(400).json({ error: "You cannot report your own listing" });
      }

      const reason = normalizeText(req.body.reason);
      const details = normalizeOptionalText(req.body.details);
      if (!reason) return res.status(400).json({ error: "Report reason is required" });

      const reporterRole = req.user.role;
      const weight = REPORT_WEIGHT_BY_ROLE[reporterRole] || 1;

      const existing = await pool.query(
        `
          SELECT id
          FROM sf_market_product_reports
          WHERE product_id = $1 AND reporter_user_id = $2
          LIMIT 1
        `,
        [product.id, req.user.id]
      );

      if (existing.rows[0]) {
        await pool.query(
          `
            UPDATE sf_market_product_reports
            SET
              reporter_role = $1,
              weight = $2,
              reason = $3,
              details = $4
            WHERE id = $5
          `,
          [reporterRole, weight, reason.slice(0, 240), details, existing.rows[0].id]
        );
      } else {
        await pool.query(
          `
            INSERT INTO sf_market_product_reports (
              id, product_id, reporter_user_id, reporter_role, weight, reason, details, created_at
            )
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
          `,
          [
            makeId(),
            product.id,
            req.user.id,
            reporterRole,
            weight,
            reason.slice(0, 240),
            details,
            nowIso(),
          ]
        );
      }

      const summary = await pool.query(
        `
          SELECT
            COUNT(*)::int AS report_count,
            SUM(CASE WHEN reporter_role = 'school' THEN weight ELSE 0 END)::int AS school_weight,
            SUM(CASE WHEN reporter_role = 'student' THEN weight ELSE 0 END)::int AS student_weight
          FROM sf_market_product_reports
          WHERE product_id = $1
        `,
        [product.id]
      );

      let moderationStatus = product.moderation_status || "active";
      let autoModerated = false;
      if (
        reporterRole === ROLE.SCHOOL &&
        actorCanModerateListing(req.user, product) &&
        moderationStatus === "active"
      ) {
        autoModerated = true;
        moderationStatus = "hidden";
        await pool.query(
          `
            UPDATE sf_market_products
            SET
              moderation_status = 'hidden',
              moderation_reason = $1,
              moderated_by_user_id = $2,
              updated_at = $3
            WHERE id = $4
          `,
          [
            `Auto-hidden by school report: ${reason.slice(0, 160)}`,
            req.user.id,
            nowIso(),
            product.id,
          ]
        );
      }

      safeNotify(
        [product.seller_user_id].filter((userId) => userId && userId !== req.user.id),
        {
          actorUserId: req.user.id,
          type: "market_product_reported",
          title: autoModerated
            ? "Your listing was auto-hidden after a school report"
            : "Your listing received a report",
          body: reason.slice(0, 220),
          entityType: "market_product",
          entityId: product.id,
        }
      );

      return res.json({
        ok: true,
        productId: product.id,
        reportCount: Number(summary.rows[0].report_count || 0),
        schoolWeight: Number(summary.rows[0].school_weight || 0),
        studentWeight: Number(summary.rows[0].student_weight || 0),
        moderationStatus,
        autoModerated,
      });
    })
  );

  app.post(
    "/market/products/:id/moderate",
    auth,
    requireRole([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const product = await fetchProductById(pool, normalizeText(req.params.id));
      if (!product) return res.status(404).json({ error: "Product not found" });
      if (!actorCanModerateListing(req.user, product)) {
        return res.status(403).json({ error: "Product is outside your moderation scope" });
      }

      const action = normalizeText(req.body.action).toLowerCase();
      const reason = normalizeOptionalText(req.body.reason);
      const statusMap = {
        hide: "hidden",
        remove: "removed",
        restore: "active",
      };
      const nextStatus = statusMap[action];
      if (!nextStatus) {
        return res.status(400).json({ error: "Action must be hide, remove, or restore" });
      }

      await pool.query(
        `
          UPDATE sf_market_products
          SET
            moderation_status = $1,
            moderation_reason = $2,
            moderated_by_user_id = $3,
            updated_at = $4
          WHERE id = $5
        `,
        [nextStatus, reason, req.user.id, nowIso(), product.id]
      );

      const updated = await fetchProductById(pool, product.id);
      safeNotify(
        [product.seller_user_id].filter((userId) => userId && userId !== req.user.id),
        {
          actorUserId: req.user.id,
          type: "market_listing_moderated",
          title: `Listing ${nextStatus}`,
          body: reason || `A moderator changed listing status to ${nextStatus}.`,
          entityType: "market_product",
          entityId: product.id,
        }
      );
      return res.json(mapProductRow(updated));
    })
  );

  app.get(
    "/market/sellers/:id/credibility",
    auth,
    requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const sellerId = normalizeText(req.params.id);
      const seller = await fetchUserById(pool, sellerId);
      if (!seller) return res.status(404).json({ error: "Seller not found" });

      const stats = await pool.query(
        `
          WITH seller_products AS (
            SELECT id
            FROM sf_market_products
            WHERE seller_user_id = $1
          )
          SELECT
            COALESCE(SUM(CASE WHEN r.reporter_role = 'school' THEN r.weight ELSE 0 END), 0)::int AS school_weight,
            COALESCE(SUM(CASE WHEN r.reporter_role = 'student' THEN r.weight ELSE 0 END), 0)::int AS student_weight,
            COALESCE(COUNT(r.*), 0)::int AS report_count,
            COALESCE(AVG(rv.rating), 0)::numeric(10,2) AS average_rating,
            COALESCE(COUNT(rv.*), 0)::int AS rating_count
          FROM seller_products sp
          LEFT JOIN sf_market_product_reports r ON r.product_id = sp.id
          LEFT JOIN sf_market_product_reviews rv ON rv.product_id = sp.id
        `,
        [sellerId]
      );

      const row = stats.rows[0] || {};
      return res.json({
        sellerUserId: sellerId,
        sellerName: seller.name || null,
        sellerRole: seller.role,
        schoolWeight: Number(row.school_weight || 0),
        studentWeight: Number(row.student_weight || 0),
        reportCount: Number(row.report_count || 0),
        averageRating: Number(row.average_rating || 0),
        ratingCount: Number(row.rating_count || 0),
        credibility:
          seller.role === "student"
            ? computeCredibilityScore(row.school_weight, row.student_weight)
            : null,
      });
    })
  );

  app.get(
    "/market/categories",
    auth,
    requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const listingType = normalizeOptionalText(req.query.listingType);
      const params = [];
      const clauses = ["status = 'approved'"];
      if (listingType) {
        params.push(normalizeListingType(listingType));
        clauses.push(`listing_type = $${params.length}`);
      }

      const schoolScopedClauses = ["school_id IS NULL"];
      if (req.user.school_id) {
        params.push(req.user.school_id);
        schoolScopedClauses.push(`school_id = $${params.length}`);
      }
      clauses.push(`(${schoolScopedClauses.join(" OR ")})`);

      const result = await pool.query(
        `
          SELECT *
          FROM sf_market_categories
          WHERE ${clauses.join(" AND ")}
          ORDER BY listing_type, is_system DESC, name ASC
          LIMIT 2000
        `,
        params
      );
      return res.json(result.rows.map(mapCategoryRow));
    })
  );

  app.get(
    "/market/category-requests",
    auth,
    requireRole([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const actor = req.user;
      const params = [];
      const clauses = ["c.status = 'pending'"];

      if (actor.role === ROLE.SCHOOL) {
        if (!actor.school_id) return res.json([]);
        params.push(actor.school_id);
        clauses.push(`c.school_id = $${params.length}`);
      } else if (actor.role === ROLE.STATE) {
        if (!actor.state_name) return res.json([]);
        params.push(actor.state_name.toLowerCase());
        clauses.push(`LOWER(s.state_name) = $${params.length}`);
      }

      const result = await pool.query(
        `
          SELECT
            c.*,
            u.name AS requested_by_name,
            s.name AS school_name,
            s.state_name AS school_state_name
          FROM sf_market_categories c
          LEFT JOIN sf_users u ON u.id = c.requested_by_user_id
          LEFT JOIN sf_schools s ON s.id = c.school_id
          WHERE ${clauses.join(" AND ")}
          ORDER BY c.created_at DESC
          LIMIT 500
        `,
        params
      );
      return res.json(
        result.rows.map((row) => ({
          ...mapCategoryRow(row),
          requestedByName: row.requested_by_name || null,
          schoolName: row.school_name || null,
          schoolStateName: row.school_state_name || null,
        }))
      );
    })
  );

  app.post(
    "/market/categories/request",
    auth,
    requireRole([ROLE.STUDENT, ROLE.SCHOOL]),
    asyncRoute(async (req, res) => {
      if (!req.user.school_id) {
        return res.status(400).json({
          error:
            "You need to belong to a school before requesting a new marketplace category.",
        });
      }

      const name = normalizeText(req.body.name);
      const listingType = normalizeListingType(
        req.body.listingType,
        req.user.role === ROLE.SCHOOL ? "school" : "student"
      );
      if (req.user.role === ROLE.SCHOOL && listingType !== "school") {
        return res
          .status(400)
          .json({ error: "School accounts can only request school listing categories" });
      }
      if (!name) return res.status(400).json({ error: "Category name is required" });
      if (name.length > 120) {
        return res
          .status(400)
          .json({ error: "Category name must be 120 characters or less" });
      }

      const normalizedName = name.toLowerCase();
      const existing = await pool.query(
        `
          SELECT id, status
          FROM sf_market_categories
          WHERE
            normalized_name = $1
            AND listing_type = $2
            AND COALESCE(school_id, '00000000-0000-0000-0000-000000000000'::uuid) =
                COALESCE($3::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
          LIMIT 1
        `,
        [normalizedName, listingType, req.user.school_id]
      );

      if (existing.rows[0]) {
        return res.status(409).json({
          error: `Category already exists with status: ${existing.rows[0].status}`,
        });
      }

      const categoryId = makeId();
      await pool.query(
        `
          INSERT INTO sf_market_categories (
            id, name, normalized_name, listing_type, status, is_system,
            school_id, requested_by_user_id, approved_by_user_id,
            created_at, updated_at
          )
          VALUES ($1,$2,$3,$4,'pending',FALSE,$5,$6,NULL,$7,$8)
        `,
        [
          categoryId,
          name,
          normalizedName,
          listingType,
          req.user.school_id,
          req.user.id,
          nowIso(),
          nowIso(),
        ]
      );

      const created = await pool.query(
        `SELECT * FROM sf_market_categories WHERE id = $1 LIMIT 1`,
        [categoryId]
      );
      return res.status(201).json(mapCategoryRow(created.rows[0]));
    })
  );

  app.post(
    "/market/categories/:id/approve",
    auth,
    requireRole([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const categoryId = normalizeText(req.params.id);
      const action = normalizeText(req.body.action).toLowerCase();
      if (action !== "approve" && action !== "reject") {
        return res
          .status(400)
          .json({ error: "Action must be either approve or reject" });
      }

      const categoryResult = await pool.query(
        `
          SELECT
            c.*,
            s.state_name AS school_state_name
          FROM sf_market_categories c
          LEFT JOIN sf_schools s ON s.id = c.school_id
          WHERE c.id = $1
          LIMIT 1
        `,
        [categoryId]
      );
      const category = categoryResult.rows[0];
      if (!category) return res.status(404).json({ error: "Category request not found" });
      if (category.status !== "pending") {
        return res.status(409).json({ error: "Category request is already resolved" });
      }

      if (req.user.role === ROLE.SCHOOL) {
        if (!req.user.school_id || String(req.user.school_id) !== String(category.school_id)) {
          return res.status(403).json({ error: "Category is outside your scope" });
        }
      }
      if (req.user.role === ROLE.STATE) {
        if (!sameState(req.user.state_name, category.school_state_name)) {
          return res.status(403).json({ error: "Category is outside your scope" });
        }
      }

      const nextStatus = action === "approve" ? "approved" : "rejected";
      await pool.query(
        `
          UPDATE sf_market_categories
          SET status = $1, approved_by_user_id = $2, updated_at = $3
          WHERE id = $4
        `,
        [nextStatus, req.user.id, nowIso(), category.id]
      );

      const updated = await pool.query(
        `SELECT * FROM sf_market_categories WHERE id = $1 LIMIT 1`,
        [category.id]
      );
      return res.json(mapCategoryRow(updated.rows[0]));
    })
  );

  app.get(
    "/market/products",
    auth,
    requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const actor = req.user;
      const params = [];
      const clauses = ["1=1"];

      const mine = normalizeBoolean(req.query.mine);
      if (mine) {
        params.push(actor.id);
        clauses.push(`p.seller_user_id = $${params.length}`);
      } else {
        clauses.push("p.is_active = TRUE");
        clauses.push("p.moderation_status = 'active'");
      }

      const listingType = normalizeOptionalText(req.query.listingType);
      if (listingType) {
        params.push(normalizeListingType(listingType));
        clauses.push(`p.listing_type = $${params.length}`);
      }

      const categoryId = normalizeOptionalText(req.query.categoryId);
      if (categoryId) {
        params.push(categoryId);
        clauses.push(`p.category_id = $${params.length}`);
      }

      const state = normalizeOptionalText(req.query.state);
      if (state) {
        params.push(state.toLowerCase());
        clauses.push(`LOWER(COALESCE(p.state_name, '')) = $${params.length}`);
      }

      const lga = normalizeOptionalText(req.query.lga);
      if (lga) {
        params.push(lga.toLowerCase());
        clauses.push(`LOWER(COALESCE(p.lga_name, '')) = $${params.length}`);
      }

      const schoolId = normalizeOptionalText(req.query.schoolId);
      if (schoolId) {
        params.push(schoolId);
        clauses.push(`p.school_id = $${params.length}`);
      }

      const sellerId = normalizeOptionalText(req.query.sellerId);
      if (sellerId) {
        params.push(sellerId);
        clauses.push(`p.seller_user_id = $${params.length}`);
      }

      const q = normalizeOptionalText(req.query.q);
      if (q) {
        params.push(`%${q.toLowerCase()}%`);
        clauses.push(
          `(LOWER(p.title) LIKE $${params.length} OR LOWER(COALESCE(p.description, '')) LIKE $${params.length})`
        );
      }

      const sellerNearMe = normalizeBoolean(req.query.sellerNearMe);
      if (sellerNearMe) {
        if (actor.lga_name) {
          params.push(actor.lga_name.toLowerCase());
          clauses.push(`LOWER(COALESCE(p.lga_name, '')) = $${params.length}`);
        } else if (actor.state_name) {
          params.push(actor.state_name.toLowerCase());
          clauses.push(`LOWER(COALESCE(p.state_name, '')) = $${params.length}`);
        }
      }

      const limit = Math.max(1, Math.min(200, normalizeInt(req.query.limit, 100, 1, 200)));
      params.push(limit);

      const query = `
        WITH review_stats AS (
          SELECT
            product_id,
            AVG(rating)::numeric(10,2) AS average_rating,
            COUNT(*)::int AS rating_count
          FROM sf_market_product_reviews
          GROUP BY product_id
        ),
        report_stats AS (
          SELECT
            product_id,
            COUNT(*)::int AS report_count,
            SUM(CASE WHEN reporter_role = 'school' THEN weight ELSE 0 END)::int AS school_report_weight,
            SUM(CASE WHEN reporter_role = 'student' THEN weight ELSE 0 END)::int AS student_report_weight
          FROM sf_market_product_reports
          GROUP BY product_id
        ),
        seller_report_stats AS (
          SELECT
            p.seller_user_id,
            SUM(CASE WHEN r.reporter_role = 'school' THEN r.weight ELSE 0 END)::int AS seller_school_report_weight,
            SUM(CASE WHEN r.reporter_role = 'student' THEN r.weight ELSE 0 END)::int AS seller_student_report_weight
          FROM sf_market_products p
          LEFT JOIN sf_market_product_reports r ON r.product_id = p.id
          GROUP BY p.seller_user_id
        )
        SELECT
          p.*,
          seller.name AS seller_name,
          seller.email AS seller_email,
          seller.is_identity_verified AS seller_verified,
          s.name AS school_name,
          c.name AS category_name,
          COALESCE(rv.average_rating, 0) AS average_rating,
          COALESCE(rv.rating_count, 0) AS rating_count,
          COALESCE(rp.report_count, 0) AS report_count,
          COALESCE(rp.school_report_weight, 0) AS school_report_weight,
          COALESCE(rp.student_report_weight, 0) AS student_report_weight,
          COALESCE(sr.seller_school_report_weight, 0) AS seller_school_report_weight,
          COALESCE(sr.seller_student_report_weight, 0) AS seller_student_report_weight
        FROM sf_market_products p
        JOIN sf_users seller ON seller.id = p.seller_user_id
        LEFT JOIN sf_schools s ON s.id = p.school_id
        LEFT JOIN sf_market_categories c ON c.id = p.category_id
        LEFT JOIN review_stats rv ON rv.product_id = p.id
        LEFT JOIN report_stats rp ON rp.product_id = p.id
        LEFT JOIN seller_report_stats sr ON sr.seller_user_id = p.seller_user_id
        WHERE ${clauses.join(" AND ")}
        ORDER BY p.updated_at DESC
        LIMIT $${params.length}
      `;

      const result = await pool.query(query, params);
      return res.json(result.rows.map(mapProductRow));
    })
  );

  app.post(
    "/market/products",
    auth,
    requireRole([ROLE.STUDENT, ROLE.SCHOOL]),
    asyncRoute(async (req, res) => {
      const actor = req.user;
      const title = normalizeText(req.body.title);
      const description = normalizeOptionalText(req.body.description);
      const mediaUrls = normalizeMediaItems(req.body.mediaUrls, 12);
      const categoryId = normalizeOptionalText(req.body.categoryId);
      const customCategoryName = normalizeOptionalText(req.body.customCategoryName);
      const condition = normalizeCondition(req.body.condition);
      const quantity = normalizeInt(req.body.quantity, 1, 1, 10000);
      const priceKobo = toKobo({
        amountKobo: req.body.priceKobo,
        amountNaira: req.body.priceNaira,
      });

      if (!title) return res.status(400).json({ error: "Product title is required" });
      if (!priceKobo) return res.status(400).json({ error: "Valid product price is required" });
      if (customCategoryName && customCategoryName.length > 120) {
        return res
          .status(400)
          .json({ error: "Custom category name must be 120 characters or less" });
      }
      if (categoryId && customCategoryName) {
        return res.status(400).json({
          error: "Use either a standardized category or a custom category, not both",
        });
      }

      const listingType = actor.role === ROLE.SCHOOL ? "school" : "student";

      let category = null;
      if (categoryId) {
        const categoryLookup = await pool.query(
          `
            SELECT *
            FROM sf_market_categories
            WHERE id = $1
            LIMIT 1
          `,
          [categoryId]
        );
        category = categoryLookup.rows[0] || null;
        if (!category) return res.status(404).json({ error: "Category not found" });
        if (category.status !== "approved") {
          return res.status(400).json({ error: "Category is not approved yet" });
        }
        if (category.listing_type !== listingType) {
          return res.status(400).json({ error: "Category does not match listing type" });
        }
        if (category.school_id && String(category.school_id) !== String(actor.school_id || "")) {
          return res
            .status(403)
            .json({ error: "Category belongs to another school's marketplace scope" });
        }
      }

      const seller = await fetchUserById(pool, actor.id);
      if (!seller) return res.status(401).json({ error: "Seller profile not found" });

      const productId = makeId();
      await pool.query(
        `
          INSERT INTO sf_market_products (
            id, seller_user_id, seller_role, school_id, state_name, lga_name,
            title, description, media_urls, category_id, custom_category_name,
            listing_type, condition, price_kobo,
            quantity_available, is_active, moderation_status, moderation_reason,
            moderated_by_user_id, created_at, updated_at
          )
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13,$14,$15,TRUE,'active',NULL,NULL,$16,$17)
        `,
        [
          productId,
          actor.id,
          listingType,
          seller.school_id || null,
          seller.state_name || seller.school_state_name || null,
          seller.lga_name || seller.school_lga_name || null,
          title.slice(0, 240),
          description,
          JSON.stringify(mediaUrls),
          category?.id || null,
          customCategoryName,
          listingType,
          condition,
          priceKobo,
          quantity,
          nowIso(),
          nowIso(),
        ]
      );

      const created = await fetchProductById(pool, productId);
      return res.status(201).json(mapProductRow(created));
    })
  );

  app.post(
    "/market/products/:id/reviews",
    auth,
    requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const product = await fetchProductById(pool, normalizeText(req.params.id));
      if (!product) return res.status(404).json({ error: "Product not found" });
      if (!product.is_active || product.moderation_status !== "active") {
        return res.status(400).json({ error: "Product is not available for reviews" });
      }
      if (product.seller_user_id === req.user.id) {
        return res.status(400).json({ error: "You cannot review your own listing" });
      }

      const rating = normalizeInt(req.body.rating, 0, 1, 5);
      if (rating < 1 || rating > 5) {
        return res.status(400).json({ error: "Rating must be between 1 and 5" });
      }

      const reviewText = normalizeOptionalText(req.body.reviewText);
      const existing = await pool.query(
        `
          SELECT id
          FROM sf_market_product_reviews
          WHERE product_id = $1 AND reviewer_user_id = $2
          LIMIT 1
        `,
        [product.id, req.user.id]
      );

      if (existing.rows[0]) {
        await pool.query(
          `
            UPDATE sf_market_product_reviews
            SET rating = $1, review_text = $2, updated_at = $3
            WHERE id = $4
          `,
          [rating, reviewText, nowIso(), existing.rows[0].id]
        );
      } else {
        await pool.query(
          `
            INSERT INTO sf_market_product_reviews (
              id, product_id, reviewer_user_id, rating, review_text, created_at, updated_at
            )
            VALUES ($1,$2,$3,$4,$5,$6,$7)
          `,
          [makeId(), product.id, req.user.id, rating, reviewText, nowIso(), nowIso()]
        );
      }

      const summary = await pool.query(
        `
          SELECT
            AVG(rating)::numeric(10,2) AS average_rating,
            COUNT(*)::int AS rating_count
          FROM sf_market_product_reviews
          WHERE product_id = $1
        `,
        [product.id]
      );
      return res.json({
        ok: true,
        productId: product.id,
        averageRating: Number(summary.rows[0].average_rating || 0),
        ratingCount: Number(summary.rows[0].rating_count || 0),
      });
    })
  );

  app.get(
    "/market/products/:id/reviews",
    auth,
    requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const product = await fetchProductById(pool, normalizeText(req.params.id));
      if (!product) return res.status(404).json({ error: "Product not found" });

      const result = await pool.query(
        `
          SELECT
            r.*,
            u.name AS reviewer_name,
            u.role AS reviewer_role
          FROM sf_market_product_reviews r
          JOIN sf_users u ON u.id = r.reviewer_user_id
          WHERE r.product_id = $1
          ORDER BY r.updated_at DESC
          LIMIT 300
        `,
        [product.id]
      );

      return res.json(
        result.rows.map((row) => ({
          id: row.id,
          productId: row.product_id,
          reviewerUserId: row.reviewer_user_id,
          reviewerName: row.reviewer_name || null,
          reviewerRole: row.reviewer_role || null,
          rating: Number(row.rating) || 0,
          reviewText: row.review_text || "",
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        }))
      );
    })
  );

  app.post(
    "/market/orders",
    auth,
    requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const actor = req.user;
      const productId = normalizeText(req.body.productId);
      const quantity = normalizeInt(req.body.quantity, 1, 1, 1000);
      const paymentModeInput = normalizeText(req.body.paymentMode).toLowerCase();
      const paymentMode = ["cash", "p2p", "transfer", "card"].includes(paymentModeInput)
        ? paymentModeInput
        : "cash";
      const isCardCheckout = paymentMode === "card";
      const buyerPaymentReference = normalizeOptionalText(
        req.body.buyerPaymentReference
      );
      if (!productId) return res.status(400).json({ error: "Product is required" });

      const product = await fetchProductById(pool, productId);
      if (!product) return res.status(404).json({ error: "Product not found" });
      if (!product.is_active || product.moderation_status !== "active") {
        return res.status(400).json({ error: "Product is unavailable for purchase" });
      }
      if (product.seller_user_id === actor.id) {
        return res.status(400).json({ error: "You cannot buy your own listing" });
      }
      if (
        (paymentMode === "transfer" || paymentMode === "p2p") &&
        (!product.seller_bank_name ||
          !product.seller_account_name ||
          !product.seller_account_number)
      ) {
        return res.status(400).json({
          error:
            "Seller has not configured account details for transfer/p2p payments yet. Use cash mode or ask seller to update account profile.",
        });
      }

      if (Number(product.quantity_available) < quantity) {
        return res.status(400).json({ error: "Insufficient stock for requested quantity" });
      }

      const total = Number(product.price_kobo) * quantity;
      const platformFeeRateBps = 200;
      const platformFeeKobo = Math.max(
        0,
        Math.round((total * platformFeeRateBps) / 10000)
      );
      const sellerNetKobo = Math.max(0, total - platformFeeKobo);
      const orderId = makeId();
      const createdAt = nowIso();
      const checkoutReference = isCardCheckout
        ? `CHK-${makeCode(10)}`
        : buyerPaymentReference;
      const claimCode = isCardCheckout ? makeCode(6) : null;
      const paymentProvider = isCardCheckout ? "studyflow_checkout" : null;
      const paymentConfirmedAt = isCardCheckout ? createdAt : null;
      const initialStatus = isCardCheckout ? "CashConfirmed" : "PendingCash";
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(
          `
            INSERT INTO sf_market_orders (
              id, product_id, buyer_user_id, seller_user_id, quantity, unit_price_kobo,
              total_amount_kobo, payment_mode, payment_provider, buyer_payment_reference,
              platform_fee_rate_bps, platform_fee_kobo, seller_net_kobo,
              status, claim_code, claim_code_generated_at,
              cash_confirmed_by_seller_at, payment_confirmed_at,
              claim_code_released_to_buyer_at, claimed_by_buyer_at, notes, created_at, updated_at
            )
            VALUES (
              $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,NULL,$20,$21,$22
            )
          `,
          [
            orderId,
            product.id,
            actor.id,
            product.seller_user_id,
            quantity,
            Number(product.price_kobo),
            total,
            paymentMode,
            paymentProvider,
            checkoutReference,
            platformFeeRateBps,
            platformFeeKobo,
            sellerNetKobo,
            initialStatus,
            claimCode,
            claimCode ? createdAt : null,
            null,
            paymentConfirmedAt,
            null,
            normalizeOptionalText(req.body.notes),
            createdAt,
            createdAt,
          ]
        );

        await client.query(
          `
            UPDATE sf_market_products
            SET quantity_available = quantity_available - $1, updated_at = $2
            WHERE id = $3
          `,
          [quantity, createdAt, product.id]
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }

      const created = await pool.query(
        `
          SELECT
            o.*,
            p.title AS product_title,
            buyer.name AS buyer_name,
            seller.name AS seller_name,
            seller.bank_name AS seller_bank_name,
            seller.bank_account_name AS seller_account_name,
            seller.bank_account_number AS seller_account_number
          FROM sf_market_orders o
          JOIN sf_market_products p ON p.id = o.product_id
          JOIN sf_users buyer ON buyer.id = o.buyer_user_id
          JOIN sf_users seller ON seller.id = o.seller_user_id
          WHERE o.id = $1
          LIMIT 1
        `,
        [orderId]
      );
      safeNotify(
        [product.seller_user_id].filter((userId) => userId && userId !== actor.id),
        {
          actorUserId: actor.id,
          type: "market_order_created",
          title: "New marketplace order",
          body: isCardCheckout
            ? `${actor.name || "Buyer"} placed a card checkout order for "${product.title}". Payment is already cleared; release the claim code after handoff.`
            : `${actor.name || "Buyer"} placed an order for "${product.title}".`,
          entityType: "market_order",
          entityId: orderId,
        }
      );
      safeAudit({
        actorUserId: actor.id,
        actorRole: actor.role,
        eventType: "market.order_created",
        status: "success",
        entityType: "market_order",
        entityId: orderId,
        summary: "Marketplace order created.",
        requestMethod: req.method,
        requestPath: req.originalUrl || req.path,
        requestIp:
          normalizeText(req.headers["x-forwarded-for"]).split(",")[0] ||
          normalizeText(req.ip || req.socket?.remoteAddress || ""),
        metadata: {
          productId: product.id,
          sellerUserId: product.seller_user_id,
          paymentMode,
          paymentProvider,
          quantity,
          totalKobo: total,
          platformFeeKobo,
        },
      });
      return res
        .status(201)
        .json(mapOrderRow(created.rows[0], { viewerUserId: actor.id }));
    })
  );

  app.get(
    "/market/orders",
    auth,
    requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const actor = req.user;
      const params = [];
      const clauses = ["1=1"];

      if (actor.role === ROLE.STUDENT || actor.role === ROLE.SCHOOL) {
        params.push(actor.id);
        clauses.push(
          `(o.buyer_user_id = $${params.length} OR o.seller_user_id = $${params.length})`
        );
      } else if (actor.role === ROLE.STATE) {
        if (!actor.state_name) return res.json([]);
        params.push(actor.state_name.toLowerCase());
        clauses.push(`LOWER(COALESCE(seller.state_name, school.state_name, '')) = $${params.length}`);
      }

      const status = normalizeOptionalText(req.query.status);
      if (status) {
        params.push(status);
        clauses.push(`o.status = $${params.length}`);
      }

      const result = await pool.query(
        `
          SELECT
            o.*,
            p.title AS product_title,
            buyer.name AS buyer_name,
            seller.name AS seller_name,
            seller.bank_name AS seller_bank_name,
            seller.bank_account_name AS seller_account_name,
            seller.bank_account_number AS seller_account_number,
            school.state_name
          FROM sf_market_orders o
          JOIN sf_market_products p ON p.id = o.product_id
          JOIN sf_users buyer ON buyer.id = o.buyer_user_id
          JOIN sf_users seller ON seller.id = o.seller_user_id
          LEFT JOIN sf_schools school ON school.id = p.school_id
          WHERE ${clauses.join(" AND ")}
          ORDER BY o.created_at DESC
          LIMIT 1000
        `,
        params
      );

      return res.json(
        result.rows.map((row) => mapOrderRow(row, { viewerUserId: actor.id }))
      );
    })
  );

  app.post(
    "/market/orders/:id/seller-confirm-cash",
    auth,
    requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const orderId = normalizeText(req.params.id);
      const orderResult = await pool.query(
        `
          SELECT *
          FROM sf_market_orders
          WHERE id = $1
          LIMIT 1
        `,
        [orderId]
      );
      const order = orderResult.rows[0];
      if (!order) return res.status(404).json({ error: "Order not found" });
      if (order.seller_user_id !== req.user.id) {
        return res
          .status(403)
          .json({ error: "Only seller can confirm payment receipt" });
      }
      if (order.status !== "PendingCash") {
        return res
          .status(409)
          .json({ error: "Order is not awaiting seller payment confirmation" });
      }

      const claimCode = makeCode(6);
      const confirmedAt = nowIso();
      await pool.query(
        `
          UPDATE sf_market_orders
          SET
            status = 'CashConfirmed',
            claim_code = $1,
            claim_code_generated_at = $2,
            cash_confirmed_by_seller_at = $3,
            payment_confirmed_at = $4,
            claim_code_released_to_buyer_at = $5,
            updated_at = $6
          WHERE id = $7
        `,
        [claimCode, confirmedAt, confirmedAt, confirmedAt, confirmedAt, confirmedAt, order.id]
      );

      safeNotify(
        [order.buyer_user_id].filter((userId) => userId && userId !== req.user.id),
        {
          actorUserId: req.user.id,
          type: "market_cash_confirmed",
          title: "Order payment confirmed by seller",
          body: `Seller confirmed ${order.payment_mode || "cash"} payment. Claim code: ${claimCode}.`,
          entityType: "market_order",
          entityId: order.id,
        }
      );
      safeInboxMessage({
        senderUserId: req.user.id,
        recipientUserId: order.buyer_user_id,
        body: `Marketplace claim code for order ${order.id.slice(
          0,
          8
        )}: ${claimCode}. Enter this code in Marketplace > Orders to complete the transaction.`,
      });
      safeAudit({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        eventType: "market.cash_confirmed",
        status: "success",
        entityType: "market_order",
        entityId: order.id,
        summary: "Seller confirmed cash and generated claim code.",
        requestMethod: req.method,
        requestPath: req.originalUrl || req.path,
        requestIp:
          normalizeText(req.headers["x-forwarded-for"]).split(",")[0] ||
          normalizeText(req.ip || req.socket?.remoteAddress || ""),
        metadata: {
          buyerUserId: order.buyer_user_id,
          sellerUserId: order.seller_user_id,
          paymentMode: order.payment_mode || "cash",
          claimCodeGenerated: true,
          claimCodeReleased: true,
        },
      });

      return res.json({
        ok: true,
        orderId: order.id,
        status: "CashConfirmed",
        claimCode,
        message:
          "Payment confirmed. Share this claim code with the buyer; buyer must submit it to complete the order.",
      });
    })
  );

  app.post(
    "/market/orders/:id/release-claim-code",
    auth,
    requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const orderId = normalizeText(req.params.id);
      const orderResult = await pool.query(
        `
          SELECT *
          FROM sf_market_orders
          WHERE id = $1
          LIMIT 1
        `,
        [orderId]
      );
      const order = orderResult.rows[0];
      if (!order) return res.status(404).json({ error: "Order not found" });
      if (order.seller_user_id !== req.user.id) {
        return res.status(403).json({ error: "Only seller can release the claim code" });
      }
      if (order.payment_mode !== "card") {
        return res.status(400).json({ error: "Claim release is only needed for card checkout orders" });
      }
      if (order.status !== "CashConfirmed") {
        return res.status(409).json({ error: "Order is not ready for claim-code release" });
      }
      if (!order.claim_code) {
        return res.status(409).json({ error: "Claim code has not been generated for this order" });
      }
      if (order.claim_code_released_to_buyer_at) {
        return res.status(409).json({ error: "Claim code has already been released to the buyer" });
      }

      const releasedAt = nowIso();
      await pool.query(
        `
          UPDATE sf_market_orders
          SET claim_code_released_to_buyer_at = $1, updated_at = $2
          WHERE id = $3
        `,
        [releasedAt, releasedAt, order.id]
      );

      safeNotify(
        [order.buyer_user_id].filter((userId) => userId && userId !== req.user.id),
        {
          actorUserId: req.user.id,
          type: "market_claim_code_released",
          title: "Seller released your marketplace claim code",
          body: `Your card checkout order is ready. Use the claim code to complete handoff for order ${order.id.slice(0, 8)}.`,
          entityType: "market_order",
          entityId: order.id,
        }
      );
      safeInboxMessage({
        senderUserId: req.user.id,
        recipientUserId: order.buyer_user_id,
        body: `Marketplace claim code for order ${order.id.slice(
          0,
          8
        )}: ${order.claim_code}. Enter this code in Marketplace > Orders after you receive the item.`,
      });
      safeAudit({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        eventType: "market.claim_code_released",
        status: "success",
        entityType: "market_order",
        entityId: order.id,
        summary: "Seller released claim code for card checkout marketplace order.",
        requestMethod: req.method,
        requestPath: req.originalUrl || req.path,
        requestIp:
          normalizeText(req.headers["x-forwarded-for"]).split(",")[0] ||
          normalizeText(req.ip || req.socket?.remoteAddress || ""),
        metadata: {
          buyerUserId: order.buyer_user_id,
          sellerUserId: order.seller_user_id,
          paymentMode: order.payment_mode || "card",
          claimCodeReleased: true,
        },
      });

      return res.json({
        ok: true,
        orderId: order.id,
        status: "CashConfirmed",
        releasedAt,
        message: "Claim code released to buyer inbox.",
      });
    })
  );

  app.post(
    "/market/orders/:id/buyer-claim",
    auth,
    requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const orderId = normalizeText(req.params.id);
      const claimCode = normalizeText(req.body.claimCode);
      if (!claimCode) return res.status(400).json({ error: "Claim code is required" });

      const orderResult = await pool.query(
        `
          SELECT *
          FROM sf_market_orders
          WHERE id = $1
          LIMIT 1
        `,
        [orderId]
      );
      const order = orderResult.rows[0];
      if (!order) return res.status(404).json({ error: "Order not found" });
      if (order.buyer_user_id !== req.user.id) {
        return res.status(403).json({ error: "Only buyer can claim this order" });
      }
      if (order.status !== "CashConfirmed") {
        return res.status(409).json({ error: "Order has not passed payment confirmation yet" });
      }
      if (order.payment_mode === "card" && !order.claim_code_released_to_buyer_at) {
        return res.status(409).json({ error: "Seller has not released the claim code yet" });
      }
      if (order.claim_code !== claimCode) {
        return res.status(400).json({ error: "Invalid claim code" });
      }

      await pool.query(
        `
          UPDATE sf_market_orders
          SET
            status = 'Completed',
            claimed_by_buyer_at = $1,
            updated_at = $2
          WHERE id = $3
        `,
        [nowIso(), nowIso(), order.id]
      );

      safeNotify(
        [order.seller_user_id].filter((userId) => userId && userId !== req.user.id),
        {
          actorUserId: req.user.id,
          type: "market_order_completed",
          title: "Marketplace order completed",
          body: "Buyer completed claim confirmation for your order.",
          entityType: "market_order",
          entityId: order.id,
        }
      );
      safeAudit({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        eventType: "market.order_completed",
        status: "success",
        entityType: "market_order",
        entityId: order.id,
        summary: "Buyer completed claim code confirmation for marketplace order.",
        requestMethod: req.method,
        requestPath: req.originalUrl || req.path,
        requestIp:
          normalizeText(req.headers["x-forwarded-for"]).split(",")[0] ||
          normalizeText(req.ip || req.socket?.remoteAddress || ""),
        metadata: {
          buyerUserId: order.buyer_user_id,
          sellerUserId: order.seller_user_id,
        },
      });

      return res.json({
        ok: true,
        orderId: order.id,
        status: "Completed",
        message: "Order completed with payment and claim confirmation.",
      });
    })
  );

  app.post(
    "/market/orders/:id/disputes",
    auth,
    requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const orderId = normalizeText(req.params.id);
      const reason = normalizeText(req.body.reason);
      const details = normalizeOptionalText(req.body.details);
      if (!orderId) return res.status(400).json({ error: "Order id is required" });
      if (!reason) return res.status(400).json({ error: "Dispute reason is required" });

      const orderResult = await pool.query(
        `
          SELECT *
          FROM sf_market_orders
          WHERE id = $1
          LIMIT 1
        `,
        [orderId]
      );
      const order = orderResult.rows[0];
      if (!order) return res.status(404).json({ error: "Order not found" });

      const isBuyer = String(order.buyer_user_id) === String(req.user.id);
      const isSeller = String(order.seller_user_id) === String(req.user.id);
      if (!isBuyer && !isSeller && req.user.role !== ROLE.FEDERAL) {
        return res.status(403).json({ error: "Order is outside your scope" });
      }

      const againstUserId = isBuyer ? order.seller_user_id : order.buyer_user_id;
      const disputeId = makeId();
      await pool.query(
        `
          INSERT INTO sf_market_disputes (
            id, order_id, raised_by_user_id, against_user_id, reason, details,
            status, created_at, updated_at
          )
          VALUES ($1,$2,$3,$4,$5,$6,'Open',$7,$8)
        `,
        [disputeId, order.id, req.user.id, againstUserId, reason.slice(0, 240), details, nowIso(), nowIso()]
      );

      safeNotify(
        [againstUserId].filter((entry) => entry && entry !== req.user.id),
        {
          actorUserId: req.user.id,
          type: "market_dispute_raised",
          title: "Marketplace dispute opened",
          body: `${req.user.name || "A user"} opened a dispute on order ${order.id.slice(0, 8)}.`,
          entityType: "market_dispute",
          entityId: disputeId,
        }
      );
      safeAudit({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        eventType: "market.dispute_opened",
        status: "success",
        entityType: "market_dispute",
        entityId: disputeId,
        summary: "Marketplace dispute opened.",
        requestMethod: req.method,
        requestPath: req.originalUrl || req.path,
        requestIp:
          normalizeText(req.headers["x-forwarded-for"]).split(",")[0] ||
          normalizeText(req.ip || req.socket?.remoteAddress || ""),
        metadata: {
          orderId: order.id,
          againstUserId,
        },
      });

      return res.status(201).json({
        ok: true,
        disputeId,
        orderId: order.id,
        status: "Open",
      });
    })
  );

  app.get(
    "/market/disputes",
    auth,
    requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const actor = req.user;
      const params = [];
      const clauses = ["1=1"];

      if (actor.role === ROLE.STUDENT) {
        params.push(actor.id);
        clauses.push(
          `(d.raised_by_user_id = $${params.length} OR d.against_user_id = $${params.length})`
        );
      } else if (actor.role === ROLE.SCHOOL) {
        if (!actor.school_id) return res.json([]);
        params.push(actor.school_id);
        clauses.push(`seller.school_id = $${params.length}`);
      } else if (actor.role === ROLE.STATE) {
        if (!actor.state_name) return res.json([]);
        params.push(actor.state_name.toLowerCase());
        clauses.push(
          `LOWER(COALESCE(seller.state_name, seller_school.state_name, '')) = $${params.length}`
        );
      }

      const statusFilter = normalizeOptionalText(req.query.status);
      if (statusFilter) {
        params.push(statusFilter);
        clauses.push(`d.status = $${params.length}`);
      }

      const result = await pool.query(
        `
          SELECT
            d.*,
            o.product_id,
            p.title AS product_title,
            raiser.name AS raised_by_name,
            against.name AS against_name
          FROM sf_market_disputes d
          JOIN sf_market_orders o ON o.id = d.order_id
          JOIN sf_market_products p ON p.id = o.product_id
          JOIN sf_users raiser ON raiser.id = d.raised_by_user_id
          LEFT JOIN sf_schools raiser_school ON raiser_school.id = raiser.school_id
          JOIN sf_users seller ON seller.id = o.seller_user_id
          LEFT JOIN sf_schools seller_school ON seller_school.id = seller.school_id
          LEFT JOIN sf_users against ON against.id = d.against_user_id
          WHERE ${clauses.join(" AND ")}
          ORDER BY d.updated_at DESC
          LIMIT 500
        `,
        params
      );

      return res.json(
        result.rows.map((row) => ({
          id: row.id,
          orderId: row.order_id,
          productId: row.product_id,
          productTitle: row.product_title || null,
          raisedByUserId: row.raised_by_user_id,
          raisedByName: row.raised_by_name || null,
          againstUserId: row.against_user_id || null,
          againstName: row.against_name || null,
          reason: row.reason || "",
          details: row.details || "",
          status: row.status,
          resolutionNote: row.resolution_note || "",
          resolvedByUserId: row.resolved_by_user_id || null,
          resolvedAt: row.resolved_at || null,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        }))
      );
    })
  );

  app.post(
    "/market/disputes/:id/resolve",
    auth,
    requireRole([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const disputeId = normalizeText(req.params.id);
      const statusInput = normalizeText(req.body.status);
      const nextStatus = statusInput === "Rejected" ? "Rejected" : "Resolved";
      const resolutionNote = normalizeOptionalText(req.body.resolutionNote);
      if (!disputeId) return res.status(400).json({ error: "Dispute id is required" });

      const disputeResult = await pool.query(
        `
          SELECT
            d.*,
            o.buyer_user_id,
            o.seller_user_id,
            seller.state_name AS seller_state_name,
            seller.school_id AS seller_school_id
          FROM sf_market_disputes d
          JOIN sf_market_orders o ON o.id = d.order_id
          JOIN sf_users seller ON seller.id = o.seller_user_id
          WHERE d.id = $1
          LIMIT 1
        `,
        [disputeId]
      );
      const dispute = disputeResult.rows[0];
      if (!dispute) return res.status(404).json({ error: "Dispute not found" });

      if (req.user.role === ROLE.SCHOOL) {
        if (!req.user.school_id || String(req.user.school_id) !== String(dispute.seller_school_id)) {
          return res.status(403).json({ error: "Dispute is outside your scope" });
        }
      }
      if (req.user.role === ROLE.STATE) {
        if (!sameState(req.user.state_name, dispute.seller_state_name)) {
          return res.status(403).json({ error: "Dispute is outside your scope" });
        }
      }

      await pool.query(
        `
          UPDATE sf_market_disputes
          SET
            status = $1,
            resolution_note = $2,
            resolved_by_user_id = $3,
            resolved_at = $4,
            updated_at = $5
          WHERE id = $6
        `,
        [nextStatus, resolutionNote, req.user.id, nowIso(), nowIso(), dispute.id]
      );

      safeNotify(
        [dispute.raised_by_user_id, dispute.against_user_id].filter(
          (entry) => entry && entry !== req.user.id
        ),
        {
          actorUserId: req.user.id,
          type: "market_dispute_resolved",
          title: "Marketplace dispute updated",
          body: `Dispute status changed to ${nextStatus}.`,
          entityType: "market_dispute",
          entityId: dispute.id,
        }
      );
      safeAudit({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        eventType: "market.dispute_resolved",
        status: "success",
        entityType: "market_dispute",
        entityId: dispute.id,
        summary: `Marketplace dispute moved to ${nextStatus}.`,
        requestMethod: req.method,
        requestPath: req.originalUrl || req.path,
        requestIp:
          normalizeText(req.headers["x-forwarded-for"]).split(",")[0] ||
          normalizeText(req.ip || req.socket?.remoteAddress || ""),
      });

      return res.json({
        ok: true,
        disputeId: dispute.id,
        status: nextStatus,
      });
    })
  );

  app.post(
    "/market/users/:id/verify",
    auth,
    requireRole([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const targetUserId = normalizeText(req.params.id);
      const verify = normalizeBoolean(req.body.verify, true);
      if (!targetUserId) return res.status(400).json({ error: "User id is required" });

      const target = await fetchUserById(pool, targetUserId);
      if (!target) return res.status(404).json({ error: "User not found" });
      if (!actorCanAccessUserScope(req.user, target)) {
        return res.status(403).json({ error: "User is outside your scope" });
      }

      await pool.query(
        `
          UPDATE sf_users
          SET
            is_identity_verified = $1,
            verified_by_user_id = $2,
            verified_at = $3,
            updated_at = $4
          WHERE id = $5
        `,
        [verify, req.user.id, verify ? nowIso() : null, nowIso(), target.id]
      );

      safeNotify([target.id].filter((entry) => entry && entry !== req.user.id), {
        actorUserId: req.user.id,
        type: "market_user_verification",
        title: verify ? "Seller verification approved" : "Seller verification removed",
        body: verify
          ? "Your marketplace verification was approved."
          : "Your marketplace verification flag was removed.",
        entityType: "user",
        entityId: target.id,
      });

      return res.json({ ok: true, userId: target.id, isIdentityVerified: verify });
    })
  );

  app.get(
    "/feed/audience/users",
    auth,
    requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const search = normalizeOptionalText(req.query.q);
      const params = [];
      const clauses = [
        "u.id <> $1",
        "u.role IN ('student', 'school', 'state', 'federal')",
      ];

      params.push(req.user.id);
      if (search) {
        params.push(`%${search.toLowerCase()}%`);
        const searchParam = `$${params.length}`;
        clauses.push(`
          (
            LOWER(u.name) LIKE ${searchParam}
            OR LOWER(u.email) LIKE ${searchParam}
            OR LOWER(COALESCE(u.role, '')) LIKE ${searchParam}
            OR LOWER(COALESCE(s.name, '')) LIKE ${searchParam}
            OR LOWER(COALESCE(u.state_name, s.state_name, '')) LIKE ${searchParam}
          )
        `);
      }

      const result = await pool.query(
        `
          SELECT
            u.id,
            u.name,
            u.email,
            u.role,
            u.avatar_url,
            u.school_id,
            u.state_name,
            u.lga_name,
            s.name AS school_name,
            s.state_name AS school_state_name,
            s.lga_name AS school_lga_name
          FROM sf_users u
          LEFT JOIN sf_schools s ON s.id = u.school_id
          WHERE ${clauses.join(" AND ")}
          ORDER BY u.name ASC, u.created_at DESC
          LIMIT 1200
        `,
        params
      );

      return res.json(
        result.rows.map((row) => ({
          id: row.id,
          name: row.name,
          email: row.email,
          role: row.role,
          avatarUrl: row.avatar_url || "",
          schoolId: row.school_id || null,
          schoolName: row.school_name || null,
          stateName: row.state_name || row.school_state_name || null,
          lgaName: row.lga_name || row.school_lga_name || null,
        }))
      );
    })
  );

  app.get(
    "/feed/posts",
    auth,
    requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const actor = req.user;
      const params = [actor.id];
      const authorFilter = normalizeText(req.query.author).toLowerCase();
      const filterClauses = [
        `(
          p.author_user_id = $1
          OR p.visibility_mode = 'everyone'
          OR (
            p.visibility_mode = 'everyone_except'
            AND NOT ($1 = ANY(COALESCE(p.visibility_selected_user_ids, ARRAY[]::uuid[])))
          )
          OR (
            p.visibility_mode = 'only_share_with'
            AND $1 = ANY(COALESCE(p.visibility_selected_user_ids, ARRAY[]::uuid[]))
          )
        )`,
      ];

      if (authorFilter === "mine") {
        filterClauses.push("p.author_user_id = $1");
      }

      const query = `
        WITH reaction_counts AS (
          SELECT
            post_id,
            COUNT(*)::int AS reactions_count,
            jsonb_object_agg(reaction, cnt) AS reaction_summary
          FROM (
            SELECT post_id, reaction, COUNT(*)::int AS cnt
            FROM sf_feed_reactions
            GROUP BY post_id, reaction
          ) t
          GROUP BY post_id
        ),
        comment_counts AS (
          SELECT post_id, COUNT(*)::int AS comments_count
          FROM sf_feed_comments
          GROUP BY post_id
        )
        SELECT
          p.*,
          author.name AS author_name,
          author.role AS author_role,
          author.avatar_url AS author_avatar_url,
          author.state_name AS author_state_name,
          author_school.name AS author_school_name,
          school.name AS scope_school_name,
          school.state_name AS scope_school_state_name,
          COALESCE(cc.comments_count, 0) AS comments_count,
          COALESCE(rc.reactions_count, 0) AS reactions_count,
          COALESCE(rc.reaction_summary, '{}'::jsonb) AS reaction_summary,
          mine.reaction AS my_reaction
        FROM sf_feed_posts p
        JOIN sf_users author ON author.id = p.author_user_id
        LEFT JOIN sf_schools author_school ON author_school.id = author.school_id
        LEFT JOIN sf_schools school ON school.id = p.scope_school_id
        LEFT JOIN comment_counts cc ON cc.post_id = p.id
        LEFT JOIN reaction_counts rc ON rc.post_id = p.id
        LEFT JOIN sf_feed_reactions mine ON mine.post_id = p.id AND mine.user_id = $1
        WHERE ${filterClauses.join(" AND ")}
        ORDER BY p.created_at DESC
        LIMIT 200
      `;

      const posts = await pool.query(query, params);
      return res.json(posts.rows.map(mapFeedPostRow));
    })
  );

  app.get(
    "/feed/posts/:id/comments",
    auth,
    requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const postId = normalizeText(req.params.id);
      const postResult = await pool.query(
        `
          SELECT p.*, s.state_name AS scope_school_state_name
          FROM sf_feed_posts p
          LEFT JOIN sf_schools s ON s.id = p.scope_school_id
          WHERE p.id = $1
          LIMIT 1
        `,
        [postId]
      );
      const post = postResult.rows[0];
      if (!post) return res.status(404).json({ error: "Post not found" });
      if (!actorCanAccessFeedPost(req.user, post)) {
        return res.status(403).json({ error: "Post is outside your scope" });
      }

      const comments = await pool.query(
        `
          SELECT
            c.*,
            u.name AS author_name,
            u.role AS author_role
          FROM sf_feed_comments c
          JOIN sf_users u ON u.id = c.author_user_id
          WHERE c.post_id = $1
          ORDER BY c.created_at ASC
          LIMIT 1000
        `,
        [post.id]
      );
      return res.json(comments.rows.map(mapFeedCommentRow));
    })
  );

  app.post(
    "/feed/posts",
    auth,
    requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const actor = req.user;
      const title = normalizeText(req.body.title);
      const body = normalizeText(req.body.body);
      if (!title || !body) {
        return res.status(400).json({ error: "Post title and body are required" });
      }

      const requestedScope = normalizeScopeType(req.body.scopeType);
      const visibilityMode = normalizeFeedVisibilityMode(req.body.visibilityMode);
      const visibilitySelectedUserIds = normalizeFeedSelectedUserIds(
        req.body.visibilitySelectedUserIds,
        actor.id
      );
      let scopeType = requestedScope || (actor.role === ROLE.FEDERAL ? "federal" : actor.role);
      let scopeStateName = null;
      let scopeSchoolId = null;

      if (actor.role === ROLE.STUDENT) {
        scopeType = "school";
        scopeSchoolId = actor.school_id || null;
        if (!scopeSchoolId) {
          if (actor.state_name) {
            scopeType = "state";
            scopeStateName = actor.state_name;
          } else {
            return res.status(400).json({
              error:
                "Student account must be linked to a school or state before creating feed posts",
            });
          }
        }
      } else if (actor.role === ROLE.SCHOOL) {
        scopeType = "school";
        scopeSchoolId = actor.school_id || null;
        if (!scopeSchoolId) {
          return res
            .status(400)
            .json({ error: "School account must be linked to a school to create posts" });
        }
      } else if (actor.role === ROLE.STATE) {
        if (scopeType === "federal") {
          return res.status(403).json({ error: "State accounts cannot post to federal scope" });
        }
        if (scopeType === "school") {
          scopeSchoolId = normalizeOptionalText(req.body.scopeSchoolId);
          if (!scopeSchoolId) {
            return res
              .status(400)
              .json({ error: "scopeSchoolId is required for school scoped posts" });
          }
          const school = await fetchSchoolById(pool, scopeSchoolId);
          if (!school || !sameState(actor.state_name, school.state_name)) {
            return res.status(403).json({ error: "School is outside your state scope" });
          }
        } else {
          scopeType = "state";
          scopeStateName = actor.state_name || null;
        }
      } else if (actor.role === ROLE.FEDERAL) {
        if (scopeType === "school") {
          scopeSchoolId = normalizeOptionalText(req.body.scopeSchoolId);
          if (!scopeSchoolId) {
            return res
              .status(400)
              .json({ error: "scopeSchoolId is required for school scoped posts" });
          }
        } else if (scopeType === "state") {
          scopeStateName = normalizeOptionalText(req.body.scopeStateName);
          if (!scopeStateName) {
            return res
              .status(400)
              .json({ error: "scopeStateName is required for state scoped posts" });
          }
        } else {
          scopeType = "federal";
        }
      }

      if (visibilityMode !== "everyone" && !visibilitySelectedUserIds.length) {
        return res.status(400).json({
          error: "Select at least one user for this privacy setting.",
        });
      }

      if (visibilitySelectedUserIds.length) {
        const audienceLookup = await pool.query(
          `
            SELECT id
            FROM sf_users
            WHERE id = ANY($1::uuid[])
              AND role IN ('student', 'school', 'state', 'federal')
          `,
          [visibilitySelectedUserIds]
        );
        if (audienceLookup.rows.length !== visibilitySelectedUserIds.length) {
          return res.status(400).json({
            error: "One or more selected privacy users no longer exist.",
          });
        }
      }

      const postId = makeId();
      await pool.query(
        `
          INSERT INTO sf_feed_posts (
            id, author_user_id, scope_type, scope_state_name, scope_school_id,
            visibility_mode, visibility_selected_user_ids,
            title, body, created_at, updated_at
          )
          VALUES ($1,$2,$3,$4,$5,$6,$7::uuid[],$8,$9,$10,$11)
        `,
        [
          postId,
          actor.id,
          scopeType,
          scopeStateName,
          scopeSchoolId,
          visibilityMode,
          visibilitySelectedUserIds,
          title.slice(0, 240),
          body,
          nowIso(),
          nowIso(),
        ]
      );

      const created = await pool.query(
        `
          SELECT
            p.*,
            u.name AS author_name,
            u.role AS author_role,
            u.avatar_url AS author_avatar_url,
            u.state_name AS author_state_name,
            author_school.name AS author_school_name,
            s.name AS scope_school_name
          FROM sf_feed_posts p
          JOIN sf_users u ON u.id = p.author_user_id
          LEFT JOIN sf_schools author_school ON author_school.id = u.school_id
          LEFT JOIN sf_schools s ON s.id = p.scope_school_id
          WHERE p.id = $1
          LIMIT 1
        `,
        [postId]
      );
      const mapped = mapFeedPostRow({
        ...created.rows[0],
        comments_count: 0,
        reactions_count: 0,
        reaction_summary: {},
        my_reaction: null,
      });
      return res.status(201).json(mapped);
    })
  );

  app.put(
    "/feed/posts/:id/privacy",
    auth,
    requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const postId = normalizeText(req.params.id);
      const visibilityMode = normalizeFeedVisibilityMode(req.body.visibilityMode);
      const visibilitySelectedUserIds = normalizeFeedSelectedUserIds(
        req.body.visibilitySelectedUserIds,
        req.user.id
      );

      const postResult = await pool.query(
        `
          SELECT *
          FROM sf_feed_posts
          WHERE id = $1
          LIMIT 1
        `,
        [postId]
      );
      const post = postResult.rows[0];
      if (!post) return res.status(404).json({ error: "Post not found" });
      if (String(post.author_user_id) !== String(req.user.id)) {
        return res.status(403).json({ error: "Only the author can update post privacy." });
      }

      if (visibilityMode !== "everyone" && !visibilitySelectedUserIds.length) {
        return res.status(400).json({
          error: "Select at least one user for this privacy setting.",
        });
      }

      if (visibilitySelectedUserIds.length) {
        const audienceLookup = await pool.query(
          `
            SELECT id
            FROM sf_users
            WHERE id = ANY($1::uuid[])
              AND role IN ('student', 'school', 'state', 'federal')
          `,
          [visibilitySelectedUserIds]
        );
        if (audienceLookup.rows.length !== visibilitySelectedUserIds.length) {
          return res.status(400).json({
            error: "One or more selected privacy users no longer exist.",
          });
        }
      }

      await pool.query(
        `
          UPDATE sf_feed_posts
          SET
            visibility_mode = $1,
            visibility_selected_user_ids = $2::uuid[],
            updated_at = $3
          WHERE id = $4
        `,
        [visibilityMode, visibilitySelectedUserIds, nowIso(), post.id]
      );

      const updated = await pool.query(
        `
          WITH reaction_counts AS (
            SELECT
              post_id,
              COUNT(*)::int AS reactions_count,
              jsonb_object_agg(reaction, cnt) AS reaction_summary
            FROM (
              SELECT post_id, reaction, COUNT(*)::int AS cnt
              FROM sf_feed_reactions
              GROUP BY post_id, reaction
            ) t
            GROUP BY post_id
          ),
          comment_counts AS (
            SELECT post_id, COUNT(*)::int AS comments_count
            FROM sf_feed_comments
            GROUP BY post_id
          )
          SELECT
            p.*,
            author.name AS author_name,
            author.role AS author_role,
            author.avatar_url AS author_avatar_url,
            author.state_name AS author_state_name,
            author_school.name AS author_school_name,
            school.name AS scope_school_name,
            COALESCE(cc.comments_count, 0) AS comments_count,
            COALESCE(rc.reactions_count, 0) AS reactions_count,
            COALESCE(rc.reaction_summary, '{}'::jsonb) AS reaction_summary,
            mine.reaction AS my_reaction
          FROM sf_feed_posts p
          JOIN sf_users author ON author.id = p.author_user_id
          LEFT JOIN sf_schools author_school ON author_school.id = author.school_id
          LEFT JOIN sf_schools school ON school.id = p.scope_school_id
          LEFT JOIN comment_counts cc ON cc.post_id = p.id
          LEFT JOIN reaction_counts rc ON rc.post_id = p.id
          LEFT JOIN sf_feed_reactions mine ON mine.post_id = p.id AND mine.user_id = $2
          WHERE p.id = $1
          LIMIT 1
        `,
        [post.id, req.user.id]
      );

      return res.json(mapFeedPostRow(updated.rows[0]));
    })
  );

  app.post(
    "/feed/posts/:id/comments",
    auth,
    requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const postId = normalizeText(req.params.id);
      const body = normalizeText(req.body.body);
      if (!body) return res.status(400).json({ error: "Comment body is required" });

      const postResult = await pool.query(
        `
          SELECT p.*, s.state_name AS scope_school_state_name
          FROM sf_feed_posts p
          LEFT JOIN sf_schools s ON s.id = p.scope_school_id
          WHERE p.id = $1
          LIMIT 1
        `,
        [postId]
      );
      const post = postResult.rows[0];
      if (!post) return res.status(404).json({ error: "Post not found" });
      if (!actorCanAccessFeedPost(req.user, post)) {
        return res.status(403).json({ error: "Post is outside your scope" });
      }

      const commentId = makeId();
      await pool.query(
        `
          INSERT INTO sf_feed_comments (
            id, post_id, author_user_id, body, created_at, updated_at
          )
          VALUES ($1,$2,$3,$4,$5,$6)
        `,
        [commentId, post.id, req.user.id, body, nowIso(), nowIso()]
      );

      const created = await pool.query(
        `
          SELECT
            c.*,
            u.name AS author_name,
            u.role AS author_role
          FROM sf_feed_comments c
          JOIN sf_users u ON u.id = c.author_user_id
          WHERE c.id = $1
          LIMIT 1
        `,
        [commentId]
      );
      return res.status(201).json(mapFeedCommentRow(created.rows[0]));
    })
  );

  app.post(
    "/feed/posts/:id/reactions",
    auth,
    requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const postId = normalizeText(req.params.id);
      const reaction = normalizeReaction(req.body.reaction);

      const postResult = await pool.query(
        `
          SELECT p.*, s.state_name AS scope_school_state_name
          FROM sf_feed_posts p
          LEFT JOIN sf_schools s ON s.id = p.scope_school_id
          WHERE p.id = $1
          LIMIT 1
        `,
        [postId]
      );
      const post = postResult.rows[0];
      if (!post) return res.status(404).json({ error: "Post not found" });
      if (!actorCanAccessFeedPost(req.user, post)) {
        return res.status(403).json({ error: "Post is outside your scope" });
      }

      const existing = await pool.query(
        `
          SELECT id, reaction
          FROM sf_feed_reactions
          WHERE post_id = $1 AND user_id = $2
          LIMIT 1
        `,
        [post.id, req.user.id]
      );

      if (existing.rows[0] && existing.rows[0].reaction === reaction) {
        await pool.query(`DELETE FROM sf_feed_reactions WHERE id = $1`, [
          existing.rows[0].id,
        ]);
      } else if (existing.rows[0]) {
        await pool.query(
          `
            UPDATE sf_feed_reactions
            SET reaction = $1, updated_at = $2
            WHERE id = $3
          `,
          [reaction, nowIso(), existing.rows[0].id]
        );
      } else {
        await pool.query(
          `
            INSERT INTO sf_feed_reactions (
              id, post_id, user_id, reaction, created_at, updated_at
            )
            VALUES ($1,$2,$3,$4,$5,$6)
          `,
          [makeId(), post.id, req.user.id, reaction, nowIso(), nowIso()]
        );
      }

      const summary = await pool.query(
        `
          SELECT
            COUNT(*)::int AS reactions_count,
            jsonb_object_agg(reaction, cnt) AS reaction_summary
          FROM (
            SELECT reaction, COUNT(*)::int AS cnt
            FROM sf_feed_reactions
            WHERE post_id = $1
            GROUP BY reaction
          ) t
        `,
        [post.id]
      );

      return res.json({
        ok: true,
        postId: post.id,
        reactionsCount: Number(summary.rows[0].reactions_count || 0),
        reactionSummary: safeJsonParse(summary.rows[0].reaction_summary, {}),
      });
    })
  );
}

module.exports = {
  bootstrapCommerceFeedSchema,
  registerCommerceFeedRoutes,
  REPORT_WEIGHT_BY_ROLE,
};
