import assert from "node:assert/strict";
import test from "node:test";
import crypto from "node:crypto";

const realFetch = globalThis.fetch;

function mockFetch(responseMap) {
  globalThis.fetch = async (url, options = {}) => {
    const entry = responseMap.find((r) => url.includes(r.path));
    if (!entry) {
      throw new Error(`Unexpected fetch: ${url}`);
    }
    if (entry.checkHeaders) {
      entry.checkHeaders(options.headers || {});
    }
    return {
      ok: entry.status >= 200 && entry.status < 300,
      status: entry.status,
      text: async () => JSON.stringify(entry.body),
    };
  };
}

async function loadOpay() {
  process.env.OPAY_MERCHANT_ID = "281821120123456";
  process.env.OPAY_PUBLIC_KEY = "OPAYPUB1234567890abcdef";
  process.env.OPAY_SECRET_KEY = "OPAYSEC1234567890abcdef";
  process.env.OPAY_BASE_URL = "https://api.opay.test";
  process.env.OPAY_RETURN_URL = "http://localhost:5173/?module=fees";

  const module = await import("../server/opay.js");
  return module.opay;
}

test("opay status reflects readiness", async () => {
  const opay = await loadOpay();
  assert.equal(opay.isReady(), true);
  const status = opay.getStatus();
  assert.equal(status.available, true);
  assert.equal(status.provider, "opay");
  assert.equal(status.mode, "opay");
  assert.equal(status.publicKey, "OPAYPUB1234567890abcdef");
});

test("opay initializeFeePayment returns normalized checkout", async () => {
  const opay = await loadOpay();
  let capturedHeaders = null;
  mockFetch([
    {
      path: "/api/v3/native/cashier/initialize",
      status: 200,
      checkHeaders: (headers) => {
        capturedHeaders = headers;
      },
      body: {
        code: "00000",
        message: "SUCCESS",
        data: {
          reference: "SF-FEE-123",
          status: "INITIALIZED",
          cashierUrl: "https://cashier.opay.test/pay/abc",
          accessCode: "ACCESS_abc",
        },
      },
    },
  ]);

  const result = await opay.initializeFeePayment({
    reference: "SF-FEE-123",
    amountKobo: 500000,
    email: "student@studyflow.com",
    metadata: { invoiceId: "inv-1", studentName: "Ada" },
  });

  assert.equal(result.provider, "opay");
  assert.equal(result.authorizationUrl, "https://cashier.opay.test/pay/abc");
  assert.equal(result.accessCode, "ACCESS_abc");
  assert.equal(result.reference, "SF-FEE-123");
  assert.equal(capturedHeaders?.["Content-Type"], "application/json");
  assert.ok(capturedHeaders?.["Signature"]?.length > 0);

  globalThis.fetch = realFetch;
});

test("opay verifyFeePayment returns normalized verification", async () => {
  const opay = await loadOpay();
  mockFetch([
    {
      path: "/api/v3/native/cashier/status",
      status: 200,
      body: {
        code: "00000",
        message: "SUCCESS",
        data: {
          status: "SUCCESS",
          reference: "SF-FEE-123",
          amount: { total: 500000, currency: "NGN" },
          paidAt: "2026-12-13T10:00:00.000Z",
        },
      },
    },
  ]);

  const result = await opay.verifyFeePayment({ reference: "SF-FEE-123" });
  assert.equal(result.transactionStatus, "SUCCESS");
  assert.equal(result.amountKobo, 500000);
  assert.equal(result.currency, "NGN");

  globalThis.fetch = realFetch;
});

test("opay verifies webhook signatures", async () => {
  const opay = await loadOpay();
  const payload = JSON.stringify({
    event: "payment.success",
    payload: {
      reference: "SF-FEE-123",
      status: "SUCCESS",
      amount: { total: 500000, currency: "NGN" },
    },
  });
  const signature = crypto
    .createHmac("sha512", "OPAYSEC1234567890abcdef")
    .update(payload)
    .digest("hex");

  assert.equal(
    opay.verifyWebhookSignature({ signature, rawBody: payload }),
    true
  );
  assert.equal(
    opay.verifyWebhookSignature({ signature: "invalid", rawBody: payload }),
    false
  );
});

test("opay parses payment.success webhook events", async () => {
  const opay = await loadOpay();
  const payload = JSON.stringify({
    event: "payment.success",
    payload: {
      reference: "SF-FEE-123",
      status: "SUCCESS",
      amount: { total: 500000, currency: "NGN" },
      paidAt: "2026-12-13T10:00:00.000Z",
    },
  });

  const event = opay.parseWebhookEvent(payload);
  assert.equal(event.eventType, "payment.success");
  assert.equal(event.verification.reference, "SF-FEE-123");
  assert.equal(event.verification.transactionStatus, "SUCCESS");
  assert.equal(event.verification.amountKobo, 500000);
});

test("opay ignores non-success webhook events", async () => {
  const opay = await loadOpay();
  const payload = JSON.stringify({
    event: "payment.success",
    payload: {
      reference: "SF-FEE-123",
      status: "PENDING",
    },
  });

  const event = opay.parseWebhookEvent(payload);
  assert.equal(event, null);
});
