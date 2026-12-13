/**
 * OPay payment-rail adapter for StudyFlow.
 *
 * This module wraps the OPay Cashier REST API and exposes the same small
 * interface that the commerce feed uses for online school-fee checkout.
 *
 * Expected environment variables:
 *   OPAY_MERCHANT_ID=281821120123456
 *   OPAY_PUBLIC_KEY=OPAYPUB1234567890abcdef
 *   OPAY_SECRET_KEY=OPAYSEC1234567890abcdef
 *   OPAY_BASE_URL=https://sandboxapi.opayweb.com  (or https://api.opayweb.com)
 *   OPAY_RETURN_URL=http://localhost:5173/?module=fees
 */

const crypto = require("crypto");

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function getConfig() {
  return {
    merchantId: normalizeText(process.env.OPAY_MERCHANT_ID),
    publicKey: normalizeText(process.env.OPAY_PUBLIC_KEY),
    secretKey: normalizeText(process.env.OPAY_SECRET_KEY),
    baseUrl:
      normalizeText(process.env.OPAY_BASE_URL) || "https://sandboxapi.opayweb.com",
    returnUrl:
      normalizeText(process.env.OPAY_RETURN_URL) || "http://localhost:5173/?module=fees",
    merchantName: normalizeText(process.env.OPAY_MERCHANT_NAME) || "StudyFlow",
  };
}

function isReady() {
  const cfg = getConfig();
  return cfg.merchantId.length > 0 && cfg.publicKey.length > 0 && cfg.secretKey.length > 0;
}

function getStatus() {
  const cfg = getConfig();
  const ready = isReady();
  return {
    available: ready,
    provider: "opay",
    mode: "opay",
    readiness: ready ? "ready" : "not_configured",
    supportedMethods: ready ? ["on_platform"] : [],
    checkoutFlow: "redirect",
    returnUrl: cfg.returnUrl,
    publicKey: cfg.publicKey || null,
    checkedAt: new Date().toISOString(),
  };
}

function signRequestBody(body, secretKey) {
  return crypto.createHmac("sha512", secretKey).update(body).digest("hex");
}

async function opayFetch(path, options = {}) {
  const cfg = getConfig();
  const url = `${cfg.baseUrl}${path}`;
  const body = options.body || "";
  const timestamp = String(Date.now());
  const nonce = crypto.randomUUID();
  const signature = signRequestBody(body, cfg.secretKey);

  const response = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${cfg.publicKey}`,
      MerchantId: cfg.merchantId,
      "Content-Type": "application/json",
      Accept: "application/json",
      Timestamp: timestamp,
      Nonce: nonce,
      Signature: signature,
      ...options.headers,
    },
  });

  const text = await response.text();
  let json = {};
  try {
    json = JSON.parse(text);
  } catch {
    // Leave json empty if OPay returns non-JSON.
  }

  if (!response.ok) {
    const message = json?.message || `OPay API error ${response.status}`;
    const error = new Error(message);
    error.status = response.status;
    error.providerResponse = json;
    throw error;
  }

  return json;
}

function initializeFeePayment({ reference, amountKobo, email, metadata = {} }) {
  if (!isReady()) {
    throw new Error("OPay is not configured");
  }

  const cfg = getConfig();
  const amount = Math.max(0, Math.round(Number(amountKobo) || 0));
  const userId = normalizeText(metadata.studentId) || "studyflow-user";
  const userName = normalizeText(metadata.studentName) || "StudyFlow User";
  const userEmail = normalizeText(email) || "payer@studyflow.com";
  const userMobile = normalizeText(metadata.userMobile) || "";
  const expireAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();

  const payload = {
    merchant: {
      merchantId: cfg.merchantId,
      merchantName: cfg.merchantName,
    },
    reference,
    amount: {
      total: amount,
      currency: "NGN",
    },
    callbackUrl: `${cfg.baseUrl}/webhook/opay`,
    returnUrl: cfg.returnUrl,
    expireAt,
    userInfo: {
      userId,
      userName,
      userEmail,
      userMobile,
    },
    metadata: {
      ...metadata,
      studyflow_reference: reference,
    },
  };

  const body = JSON.stringify(payload);

  return opayFetch("/api/v3/native/cashier/initialize", {
    method: "POST",
    body,
  }).then((json) => {
    const data = json?.data || {};
    return {
      provider: "opay",
      providerStatus: data.status || "initialized",
      reference: data.reference || reference,
      accessCode: data.accessCode || "",
      authorizationUrl: data.cashierUrl || data.authorizationUrl || "",
      raw: data,
    };
  });
}

function verifyFeePayment({ reference }) {
  if (!isReady()) {
    throw new Error("OPay is not configured");
  }

  const cfg = getConfig();
  const payload = {
    merchantId: cfg.merchantId,
    reference,
  };
  const body = JSON.stringify(payload);

  return opayFetch("/api/v3/native/cashier/status", {
    method: "POST",
    body,
  }).then((json) => {
    const data = json?.data || {};
    return {
      provider: "opay",
      transactionStatus: data.status || "unknown",
      reference: data.reference || reference,
      amountKobo: Number(data?.amount?.total) || 0,
      currency: data?.amount?.currency || "NGN",
      paidAt: data.paidAt || null,
      raw: data,
    };
  });
}

function verifyWebhookSignature({ signature, rawBody }) {
  const cfg = getConfig();
  if (!cfg.secretKey) return false;
  const expected = signRequestBody(rawBody, cfg.secretKey);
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

  const data = payload?.payload || payload?.data || {};
  const eventType = normalizeText(payload?.event || payload?.eventType || "");
  const status = normalizeText(data?.status || "");

  if (status !== "SUCCESS") return null;

  return {
    eventType: eventType || "charge.success",
    verification: {
      reference: normalizeText(data.reference),
      amountKobo: Number(data?.amount?.total) || 0,
      currency: data?.amount?.currency || "NGN",
      paidAt: data.paidAt || null,
      transactionStatus: status || "success",
      provider: "opay",
      raw: data,
    },
  };
}

const opay = {
  isReady,
  getStatus,
  initializeFeePayment,
  verifyFeePayment,
  verifyWebhookSignature,
  parseWebhookEvent,
};

module.exports = { opay };
