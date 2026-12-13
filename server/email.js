/**
 * StudyFlow email adapter.
 *
 * Supports:
 *   - Resend (https://resend.com)
 *   - SMTP via Nodemailer
 *   - Log-only fallback for development
 *
 * Required env vars:
 *   EMAIL_PROVIDER=resend|smtp|log
 *   EMAIL_FROM=noreply@studyflow.com
 *
 * For Resend:
 *   RESEND_API_KEY=...
 *
 * For SMTP:
 *   SMTP_HOST=...
 *   SMTP_PORT=587
 *   SMTP_USER=...
 *   SMTP_PASS=...
 */

function normalizeText(value) {
  if (value === null || value === undefined) return "";
  return String(value).trim();
}

function getFromAddress() {
  return normalizeText(process.env.EMAIL_FROM) || "StudyFlow <noreply@studyflow.com>";
}

function buildEmailSubject(payload) {
  return payload.title || "StudyFlow Notification";
}

function buildEmailHtml(payload) {
  const title = escapeHtml(payload.title || "StudyFlow");
  const body = escapeHtml(payload.body || "").replace(/\n/g, "<br>");
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title}</title>
  <style>
    body { margin: 0; padding: 0; background: #f4f6f8; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; }
    .container { max-width: 600px; margin: 24px auto; background: #ffffff; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 12px rgba(0,0,0,0.06); }
    .header { background: #4f46e5; padding: 28px; text-align: center; }
    .header h1 { color: #ffffff; margin: 0; font-size: 22px; }
    .content { padding: 28px; color: #111827; font-size: 15px; line-height: 1.6; }
    .footer { padding: 20px 28px; background: #f9fafb; color: #6b7280; font-size: 12px; text-align: center; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <h1>${title}</h1>
    </div>
    <div class="content">
      <p>${body}</p>
    </div>
    <div class="footer">
      This message was sent by StudyFlow. Please do not reply to this email.
    </div>
  </div>
</body>
</html>`;
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

async function sendResend({ to, subject, html, text }) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) throw new Error("RESEND_API_KEY is not configured");

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      from: getFromAddress(),
      to,
      subject,
      html,
      text,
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
    throw new Error(body.message || `Resend email failed (${response.status})`);
  }

  return { ok: true, provider: "resend", id: body.id || null, body };
}

async function sendSmtp({ to, subject, html, text }) {
  const nodemailer = require("nodemailer");
  const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT) || 587,
    secure: Number(process.env.SMTP_PORT) === 465,
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    },
  });

  const info = await transporter.sendMail({
    from: getFromAddress(),
    to,
    subject,
    text,
    html,
  });

  return { ok: true, provider: "smtp", messageId: info.messageId };
}

async function sendLogOnly({ to, subject, text }) {
  console.log(`[EMAIL] To: ${to} | Subject: ${subject} | Body: ${text}`);
  return { ok: true, provider: "log", messageId: null };
}

const providers = {
  resend: sendResend,
  smtp: sendSmtp,
  log: sendLogOnly,
};

function getEmailProvider() {
  const configured = normalizeText(process.env.EMAIL_PROVIDER).toLowerCase();
  return providers[configured] || providers.log;
}

function isEmailConfigured() {
  const configured = normalizeText(process.env.EMAIL_PROVIDER).toLowerCase();
  if (configured === "resend") return Boolean(process.env.RESEND_API_KEY);
  if (configured === "smtp") {
    return Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
  }
  return configured !== "" && configured !== "log";
}

async function sendEmail({ to, subject, html, text }) {
  if (!to || !subject) {
    throw new Error("Both 'to' and 'subject' are required");
  }
  const provider = getEmailProvider();
  return provider({ to, subject, html: html || buildEmailHtml({ title: subject, body: text || "" }), text: text || "" });
}

async function sendNotificationEmail({ to, payload }) {
  const subject = buildEmailSubject(payload);
  const html = buildEmailHtml(payload);
  const text = payload.body || "";
  return sendEmail({ to, subject, html, text });
}

module.exports = {
  buildEmailHtml,
  buildEmailSubject,
  isEmailConfigured,
  sendEmail,
  sendNotificationEmail,
};
