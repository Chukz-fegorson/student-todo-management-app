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
    return {
      ok: entry.status >= 200 && entry.status < 300,
      status: entry.status,
      text: async () => JSON.stringify(entry.body),
    };
  };
}

async function loadPaystack() {
  process.env.PAYMENT_PROVIDER_MODE = "paystack";
  process.env.PAYSTACK_SECRET_KEY = "sk_test_demo_secret_key";
  process.env.PAYSTACK_PUBLIC_KEY = "pk_test_demo_public_key";
  process.env.PAYSTACK_BASE_URL = "https://api.paystack.test";
  process.env.PAYSTACK_CALLBACK_URL = "http://localhost:5173/?module=fees";

  const module = await import("../server/paystack.js");
  return module.paystack;
}

test("paystack status reflects readiness", async () => {
  const paystack = await loadPaystack();
  assert.equal(paystack.isReady(), true);
  const status = paystack.getStatus();
  assert.equal(status.available, true);
  assert.equal(status.provider, "paystack");
  assert.equal(status.mode, "paystack");
  assert.equal(status.publicKey, "pk_test_demo_public_key");
});

test("paystack initializeFeePayment returns normalized checkout", async () => {
  const paystack = await loadPaystack();
  mockFetch([
    {
      path: "/transaction/initialize",
      status: 200,
      body: {
        status: true,
        message: "Authorization URL created",
        data: {
          authorization_url: "https://checkout.paystack.test/pay/abc",
          access_code: "ACCESS_abc",
          reference: "SF-FEE-123",
        },
      },
    },
  ]);

  const result = await paystack.initializeFeePayment({
    reference: "SF-FEE-123",
    amountKobo: 500000,
    email: "student@studyflow.com",
    metadata: { invoiceId: "inv-1" },
  });

  assert.equal(result.provider, "paystack");
  assert.equal(result.authorizationUrl, "https://checkout.paystack.test/pay/abc");
  assert.equal(result.accessCode, "ACCESS_abc");
  assert.equal(result.reference, "SF-FEE-123");

  globalThis.fetch = realFetch;
});

test("paystack verifyFeePayment returns normalized verification", async () => {
  const paystack = await loadPaystack();
  mockFetch([
    {
      path: "/transaction/verify/SF-FEE-123",
      status: 200,
      body: {
        status: true,
        message: "Verification successful",
        data: {
          status: "success",
          reference: "SF-FEE-123",
          amount: 500000,
          currency: "NGN",
          paid_at: "2026-12-13T10:00:00.000Z",
        },
      },
    },
  ]);

  const result = await paystack.verifyFeePayment({ reference: "SF-FEE-123" });
  assert.equal(result.transactionStatus, "success");
  assert.equal(result.amountKobo, 500000);
  assert.equal(result.currency, "NGN");

  globalThis.fetch = realFetch;
});

test("paystack verifies webhook signatures", async () => {
  const paystack = await loadPaystack();
  const payload = JSON.stringify({ event: "charge.success", data: { reference: "SF-FEE-123", amount: 500000 } });
  const signature = crypto.createHmac("sha512", "sk_test_demo_secret_key").update(payload).digest("hex");

  assert.equal(
    paystack.verifyWebhookSignature({ signature, rawBody: payload }),
    true
  );
  assert.equal(
    paystack.verifyWebhookSignature({ signature: "invalid", rawBody: payload }),
    false
  );
});

test("paystack parses charge.success webhook events", async () => {
  const paystack = await loadPaystack();
  const payload = JSON.stringify({
    event: "charge.success",
    data: {
      reference: "SF-FEE-123",
      amount: 500000,
      currency: "NGN",
      status: "success",
      paid_at: "2026-12-13T10:00:00.000Z",
    },
  });

  const event = paystack.parseWebhookEvent(payload);
  assert.equal(event.eventType, "charge.success");
  assert.equal(event.verification.reference, "SF-FEE-123");
  assert.equal(event.verification.amountKobo, 500000);
});

test("paystack ignores non-charge-success events", async () => {
  const paystack = await loadPaystack();
  const event = paystack.parseWebhookEvent(JSON.stringify({ event: "transfer.success" }));
  assert.equal(event, null);
});
