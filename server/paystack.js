/**
 * Paystack payment-rail adapter for StudyFlow.
 *
 * This module wraps the Paystack REST API and exposes a small, testable
 * interface that the commerce feed uses for online school-fee checkout.
 *
 * Expected environment variables:
 *   PAYMENT_PROVIDER_MODE=paystack   (any other value disables the rail)
 *   PAYSTACK_SECRET_KEY=sk_test_...  (or sk_live_...)
 *   PAYSTACK_PUBLIC_KEY=pk_test_...  (optional, surfaced to the frontend)
 *   PAYSTACK_BASE_URL=https://api.paystack.co
 *   PAYSTACK_CALLBACK_URL=http://localhost:5173/?module=fees
 */

const crypto = require("crypto");

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function getConfig() {
  return {
    mode: normalizeText(process.env.PAYMENT_PROVIDER_MODE).toLowerCase(),
    secretKey: normalizeText(process.env.PAYSTACK_SECRET_KEY),
    publicKey: normalizeText(process.env.PAYSTACK_PUBLIC_KEY),
    baseUrl: normalizeText(process.env.PAYSTACK_BASE_URL) || "https://api.paystack.co",
    callbackUrl: normalizeText(process.env.PAYSTACK_CALLBACK_URL) || "http://localhost:5173/?module=fees",
  };
}

function isReady() {
  const cfg = getConfig();
  return cfg.mode === "paystack" && cfg.secretKey.length > 0;
}

function getStatus() {
  const cfg = getConfig();
  const ready = isReady();
  return {
    available: ready,
    provider: "paystack",
    mode: "paystack",
    readiness: ready ? "ready" : "not_configured",
    supportedMethods: ready ? ["on_platform"] : [],
    checkoutFlow: "redirect",
    callbackUrl: cfg.callbackUrl,
    publicKey: cfg.publicKey || null,
    checkedAt: new Date().toISOString(),
  };
}

async function paystackFetch(path, options = {}) {
  const cfg = getConfig();
  const url = `${cfg.baseUrl}${path}`;
  const response = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${cfg.secretKey}`,
      "Content-Type": "application/json",
      Accept: "application/json",
      ...options.headers,
    },
  });

  const text = await response.text();
  let json = {};
  try {
    json = JSON.parse(text);
  } catch {
    // Leave json empty if Paystack returns non-JSON.
  }

  if (!response.ok) {
    const message = json?.message || `Paystack API error ${response.status}`;
    const error = new Error(message);
    error.status = response.status;
    error.providerResponse = json;
    throw error;
  }

  return json;
}

function initializeFeePayment({ reference, amountKobo, email, metadata = {} }) {
  if (!isReady()) {
    throw new Error("Paystack is not configured");
  }

  const cfg = getConfig();
  const amount = Math.max(0, Math.round(Number(amountKobo) || 0));
  const payload = {
    reference,
    amount,
    email: normalizeText(email) || "payer@studyflow.com",
    callback_url: cfg.callbackUrl,
    metadata: {
      ...metadata,
      studyflow_reference: reference,
    },
  };

  return paystackFetch("/transaction/initialize", {
    method: "POST",
    body: JSON.stringify(payload),
  }).then((json) => {
    const data = json?.data || {};
    return {
      provider: "paystack",
      providerStatus: data.status || "initialized",
      reference: data.reference || reference,
      accessCode: data.access_code || "",
      authorizationUrl: data.authorization_url || "",
      raw: data,
    };
  });
}

function verifyFeePayment({ reference }) {
  if (!isReady()) {
    throw new Error("Paystack is not configured");
  }

  return paystackFetch(`/transaction/verify/${encodeURIComponent(reference)}`, {
    method: "GET",
  }).then((json) => {
    const data = json?.data || {};
    return {
      provider: "paystack",
      transactionStatus: data.status || "unknown",
      reference: data.reference || reference,
      amountKobo: Number(data.amount) || 0,
      currency: data.currency || "NGN",
      paidAt: data.paid_at || null,
      raw: data,
    };
  });
}

function verifyWebhookSignature({ signature, rawBody }) {
  const cfg = getConfig();
  if (!cfg.secretKey) return false;
  const expected = crypto
    .createHmac("sha512", cfg.secretKey)
    .update(rawBody)
    .digest("hex");
  const actual = normalizeText(signature);
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}

function parseWebhookEvent(rawBody) {
  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return null;
  }

  const eventType = normalizeText(payload?.event);
  if (eventType !== "charge.success") return null;

  const data = payload?.data || {};
  return {
    eventType,
    verification: {
      reference: normalizeText(data.reference),
      amountKobo: Number(data.amount) || 0,
      currency: data.currency || "NGN",
      paidAt: data.paid_at || null,
      transactionStatus: data.status || "success",
      provider: "paystack",
      raw: data,
    },
  };
}

const paystack = {
  isReady,
  getStatus,
  initializeFeePayment,
  verifyFeePayment,
  verifyWebhookSignature,
  parseWebhookEvent,
};

module.exports = { paystack };
