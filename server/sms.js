/**
 * StudyFlow SMS adapter.
 *
 * Supports multiple providers via a normalized interface. Currently
 * implements Termii (popular in Nigeria). Additional providers can be
 * added by extending the providers map.
 *
 * Required env vars for Termii:
 *   SMS_PROVIDER=termii
 *   TERMII_API_KEY=...
 *   TERMII_SENDER_ID=StudyFlow
 */

function normalizeText(value) {
  if (value === null || value === undefined) return "";
  return String(value).trim();
}

function normalizePhone(value) {
  const digits = normalizeText(value).replace(/\D/g, "");
  if (!digits) return "";
  // Nigeria: ensure leading 234 and drop leading 0.
  if (digits.length === 11 && digits.startsWith("0")) {
    return `234${digits.slice(1)}`;
  }
  if (digits.length === 13 && digits.startsWith("234")) {
    return digits;
  }
  if (digits.length === 10) {
    return `234${digits}`;
  }
  return digits;
}

async function sendTermii({ to, message, senderId }) {
  const apiKey = process.env.TERMII_API_KEY;
  if (!apiKey) {
    throw new Error("TERMII_API_KEY is not configured");
  }

  const response = await fetch("https://api.ng.termii.com/api/sms/send", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      to: normalizePhone(to),
      from: senderId || process.env.TERMII_SENDER_ID || "StudyFlow",
      sms: message,
      type: "plain",
      channel: "generic",
      api_key: apiKey,
    }),
  });

  const bodyText = await response.text();
  let body;
  try {
    body = JSON.parse(bodyText);
  } catch {
    body = { raw: bodyText };
  }

  if (!response.ok) {
    throw new Error(body.message || `Termii SMS failed (${response.status})`);
  }

  return { ok: true, provider: "termii", messageId: body.message_id || body.messageId || null, body };
}

async function sendLogOnly({ to, message }) {
  // Safe fallback for development or when no provider is configured.
  console.log(`[SMS] To: ${to} | Message: ${message}`);
  return { ok: true, provider: "log", messageId: null };
}

const providers = {
  termii: sendTermii,
  log: sendLogOnly,
};

function getSmsProvider() {
  const configured = normalizeText(process.env.SMS_PROVIDER).toLowerCase();
  return providers[configured] || providers.log;
}

function isSmsConfigured() {
  const configured = normalizeText(process.env.SMS_PROVIDER).toLowerCase();
  if (configured === "termii") return Boolean(process.env.TERMII_API_KEY);
  return configured !== "" && configured !== "log";
}

async function sendSms({ to, message, senderId }) {
  if (!to || !message) {
    throw new Error("Both 'to' and 'message' are required");
  }
  const provider = getSmsProvider();
  return provider({ to, message, senderId });
}

function formatFeeReminder({ studentName, invoiceTitle, amountNaira, dueDate, schoolName }) {
  const amount = `N${Number(amountNaira || 0).toLocaleString()}`;
  const due = dueDate || "soon";
  return `StudyFlow: Fee reminder from ${schoolName || "your school"}. ${studentName || "Your child"} has ${invoiceTitle || "a school fee"} of ${amount} due ${due}. Please pay on time. Login to StudyFlow for details.`;
}

module.exports = {
  formatFeeReminder,
  isSmsConfigured,
  normalizePhone,
  sendSms,
};
