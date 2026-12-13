/**
 * Web push notification helper for StudyFlow.
 *
 * Requires VAPID keys in environment variables:
 *   VAPID_PUBLIC_KEY=...
 *   VAPID_PRIVATE_KEY=...
 *   VAPID_SUBJECT=mailto:admin@studyflow.com
 *
 * If keys are missing, push sending is silently disabled.
 */

const webpush = require("web-push");

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function getVapidConfig() {
  return {
    publicKey: normalizeText(process.env.VAPID_PUBLIC_KEY),
    privateKey: normalizeText(process.env.VAPID_PRIVATE_KEY),
    subject: normalizeText(process.env.VAPID_SUBJECT) || "mailto:admin@studyflow.com",
  };
}

function isPushConfigured() {
  const cfg = getVapidConfig();
  return cfg.publicKey.length > 0 && cfg.privateKey.length > 0;
}

function configureWebPush() {
  const cfg = getVapidConfig();
  if (!isPushConfigured()) return false;
  webpush.setVapidDetails(cfg.subject, cfg.publicKey, cfg.privateKey);
  return true;
}

function getPushPublicKey() {
  return getVapidConfig().publicKey || null;
}

const configured = configureWebPush();

async function sendPushNotification({ pool, userId, title, body, data = {} }) {
  if (!configured || !pool || !userId) return { sent: 0, failed: 0 };

  const result = await pool.query(
    `
      SELECT id, endpoint, p256dh, auth, expires_at
      FROM sf_push_subscriptions
      WHERE user_id = $1
        AND (expires_at IS NULL OR expires_at > NOW())
    `,
    [userId]
  );

  let sent = 0;
  let failed = 0;
  const payload = JSON.stringify({
    title: title || "StudyFlow",
    body: body || "",
    data,
    icon: "/vite.svg",
    badge: "/vite.svg",
  });

  for (const row of result.rows) {
    const subscription = {
      endpoint: row.endpoint,
      keys: {
        p256dh: row.p256dh,
        auth: row.auth,
      },
    };

    try {
      await webpush.sendNotification(subscription, payload);
      sent += 1;
    } catch (error) {
      failed += 1;
      const status = error?.statusCode;
      if (status === 404 || status === 410) {
        await pool.query("DELETE FROM sf_push_subscriptions WHERE id = $1", [row.id]).catch(() => {});
      }
    }
  }

  return { sent, failed };
}

async function sendPushToUsers({ pool, userIds, title, body, data = {} }) {
  if (!configured || !pool || !Array.isArray(userIds)) return { sent: 0, failed: 0 };

  let sent = 0;
  let failed = 0;
  for (const userId of userIds) {
    const result = await sendPushNotification({ pool, userId, title, body, data });
    sent += result.sent;
    failed += result.failed;
  }
  return { sent, failed };
}

module.exports = {
  configureWebPush,
  getPushPublicKey,
  isPushConfigured,
  sendPushNotification,
  sendPushToUsers,
};
