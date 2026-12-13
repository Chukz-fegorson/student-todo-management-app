/**
 * WebAuthn / biometric login routes for StudyFlow.
 *
 * Endpoints:
 *   POST /auth/webauthn/register-options      (auth required)
 *   POST /auth/webauthn/register-verify       (auth required)
 *   POST /auth/webauthn/authenticate-options
 *   POST /auth/webauthn/authenticate-verify
 */

const {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} = require("@simplewebauthn/server");

function normalizeBase64url(value) {
  return typeof value === "string" ? value.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") : "";
}

function getRpConfig(APP_BASE_URL) {
  const base = typeof APP_BASE_URL === "string" ? APP_BASE_URL.trim() : "";
  let rpId = process.env.WEBAUTHN_RP_ID?.trim() || "";
  let rpName = process.env.WEBAUTHN_RP_NAME?.trim() || "StudyFlow";

  if (!rpId && base) {
    try {
      const url = new URL(base);
      rpId = url.hostname;
    } catch {
      // ignore
    }
  }

  const origin = base || (rpId ? `https://${rpId}` : "https://localhost");
  return { rpId: rpId || "localhost", rpName, origin };
}

function registerWebAuthnRoutes(deps) {
  const {
    app,
    asyncRoute,
    auth,
    normalizeText,
    normalizeEmail,
    normalizeOptionalText,
    pool,
    makeId,
    nowIso,
    findUserById,
    signToken,
    safeAudit,
    requestIp,
    mapUser,
    APP_BASE_URL,
  } = deps;

  const { rpId, rpName, origin } = getRpConfig(APP_BASE_URL);

  async function bootstrapSchema() {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS sf_webauthn_credentials (
        id UUID PRIMARY KEY,
        user_id UUID NOT NULL REFERENCES sf_users(id) ON DELETE CASCADE,
        credential_id TEXT NOT NULL UNIQUE,
        public_key TEXT NOT NULL,
        counter INTEGER NOT NULL DEFAULT 0,
        device_type TEXT,
        backed_up BOOLEAN DEFAULT FALSE,
        transports TEXT[] DEFAULT ARRAY[]::TEXT[],
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_used_at TIMESTAMPTZ
      )
    `);
    await pool.query(`
      CREATE INDEX IF NOT EXISTS idx_sf_webauthn_credentials_user
        ON sf_webauthn_credentials(user_id)
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS sf_webauthn_challenges (
        id UUID PRIMARY KEY,
        user_id UUID REFERENCES sf_users(id) ON DELETE CASCADE,
        challenge TEXT NOT NULL,
        purpose TEXT NOT NULL CHECK (purpose IN ('registration', 'authentication')),
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query(`
      CREATE INDEX IF NOT EXISTS idx_sf_webauthn_challenges_user
        ON sf_webauthn_challenges(user_id, purpose)
    `);
  }

  async function storeChallenge(userId, challenge, purpose) {
    const id = makeId();
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
    await pool.query(
      `
        INSERT INTO sf_webauthn_challenges (id, user_id, challenge, purpose, expires_at)
        VALUES ($1, $2, $3, $4, $5)
      `,
      [id, userId, challenge, purpose, expiresAt]
    );
    return id;
  }

  async function consumeChallenge(userId, purpose) {
    const result = await pool.query(
      `
        SELECT id, challenge
        FROM sf_webauthn_challenges
        WHERE user_id = $1 AND purpose = $2 AND expires_at > NOW()
        ORDER BY created_at DESC
        LIMIT 1
      `,
      [userId, purpose]
    );
    const row = result.rows[0];
    if (!row) return null;
    await pool.query("DELETE FROM sf_webauthn_challenges WHERE id = $1", [row.id]);
    return row.challenge;
  }

  async function cleanupExpiredChallenges() {
    try {
      await pool.query("DELETE FROM sf_webauthn_challenges WHERE expires_at <= NOW()");
    } catch {
      // Best-effort cleanup.
    }
  }

  app.post(
    "/auth/webauthn/register-options",
    auth,
    asyncRoute(async (req, res) => {
      const userId = req.user.id;
      const existing = await pool.query(
        "SELECT credential_id FROM sf_webauthn_credentials WHERE user_id = $1",
        [userId]
      );

      const options = await generateRegistrationOptions({
        rpName,
        rpId,
        userId,
        userName: normalizeText(req.user.email) || `user-${userId}`,
        userDisplayName: normalizeText(req.user.name) || "StudyFlow User",
        attestationType: "none",
        excludeCredentials: existing.rows.map((row) => ({
          id: row.credential_id,
          type: "public-key",
        })),
        authenticatorSelection: {
          residentKey: "preferred",
          userVerification: "preferred",
        },
      });

      await storeChallenge(userId, options.challenge, "registration");
      cleanupExpiredChallenges();

      return res.json({ options, rpId });
    })
  );

  app.post(
    "/auth/webauthn/register-verify",
    auth,
    asyncRoute(async (req, res) => {
      const userId = req.user.id;
      const challenge = await consumeChallenge(userId, "registration");
      if (!challenge) {
        return res.status(400).json({ error: "Registration challenge expired or missing. Try again." });
      }

      const verification = await verifyRegistrationResponse({
        response: req.body,
        expectedChallenge: challenge,
        expectedOrigin: origin,
        expectedRPID: rpId,
        requireUserVerification: false,
      });

      if (!verification.verified || !verification.registrationInfo) {
        return res.status(400).json({ error: "Could not verify biometric credential." });
      }

      const info = verification.registrationInfo;
      await pool.query(
        `
          INSERT INTO sf_webauthn_credentials (
            id, user_id, credential_id, public_key, counter, device_type, backed_up, transports,
            created_at, updated_at
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)
          ON CONFLICT (credential_id)
          DO UPDATE SET
            public_key = EXCLUDED.public_key,
            counter = EXCLUDED.counter,
            device_type = EXCLUDED.device_type,
            backed_up = EXCLUDED.backed_up,
            transports = EXCLUDED.transports,
            updated_at = EXCLUDED.updated_at
        `,
        [
          makeId(),
          userId,
          info.credential.id,
          Buffer.from(info.credential.publicKey).toString("base64url"),
          info.credential.counter,
          info.credentialDeviceType || null,
          info.credentialBackedUp || false,
          Array.isArray(info.credential.transports) ? info.credential.transports : [],
          nowIso(),
        ]
      );

      safeAudit({
        actorUserId: userId,
        actorRole: req.user.role,
        eventType: "auth.webauthn.register",
        status: "success",
        entityType: "user",
        entityId: userId,
        summary: "Biometric login credential registered.",
        requestMethod: req.method,
        requestPath: req.originalUrl || req.path,
        requestIp: requestIp(req),
      });

      return res.json({ ok: true, message: "Fingerprint login enabled." });
    })
  );

  app.post(
    "/auth/webauthn/authenticate-options",
    asyncRoute(async (req, res) => {
      const email = normalizeEmail(req.body.email);
      if (!email) {
        return res.status(400).json({ error: "Email is required." });
      }

      const userResult = await pool.query(
        "SELECT id FROM sf_users WHERE email = $1 LIMIT 1",
        [email]
      );
      const user = userResult.rows[0];
      if (!user) {
        return res.status(404).json({ error: "No account found with that email." });
      }

      const credentials = await pool.query(
        `
          SELECT credential_id, transports
          FROM sf_webauthn_credentials
          WHERE user_id = $1
        `,
        [user.id]
      );

      if (!credentials.rows.length) {
        return res.status(404).json({ error: "No biometric credential found. Sign in with password first." });
      }

      const options = await generateAuthenticationOptions({
        rpId,
        allowCredentials: credentials.rows.map((row) => ({
          id: row.credential_id,
          type: "public-key",
          transports: Array.isArray(row.transports) ? row.transports : [],
        })),
        userVerification: "preferred",
      });

      await storeChallenge(user.id, options.challenge, "authentication");
      cleanupExpiredChallenges();

      return res.json({ options, rpId, userId: user.id });
    })
  );

  app.post(
    "/auth/webauthn/authenticate-verify",
    asyncRoute(async (req, res) => {
      const userId = normalizeOptionalText(req.body.userId);
      const challenge = userId ? await consumeChallenge(userId, "authentication") : null;
      if (!userId || !challenge) {
        return res.status(400).json({ error: "Authentication challenge expired or missing. Try again." });
      }

      const credentialResult = await pool.query(
        `
          SELECT c.*, u.status AS user_status
          FROM sf_webauthn_credentials c
          JOIN sf_users u ON u.id = c.user_id
          WHERE c.user_id = $1 AND c.credential_id = $2
          LIMIT 1
        `,
        [userId, normalizeBase64url(req.body.id)]
      );
      const credential = credentialResult.rows[0];
      if (!credential) {
        return res.status(401).json({ error: "Biometric credential not recognized." });
      }
      if (credential.user_status === "suspended") {
        return res.status(403).json({ error: "Account suspended. Contact support." });
      }

      const verification = await verifyAuthenticationResponse({
        response: req.body,
        expectedChallenge: challenge,
        expectedOrigin: origin,
        expectedRPID: rpId,
        credential: {
          id: credential.credential_id,
          publicKey: Buffer.from(credential.public_key, "base64url"),
          counter: Number(credential.counter) || 0,
          transports: Array.isArray(credential.transports) ? credential.transports : [],
        },
        requireUserVerification: false,
      });

      if (!verification.verified) {
        return res.status(401).json({ error: "Biometric authentication failed." });
      }

      await pool.query(
        `
          UPDATE sf_webauthn_credentials
          SET counter = $1, last_used_at = $2, updated_at = $2
          WHERE id = $3
        `,
        [verification.authenticationInfo.newCounter, nowIso(), credential.id]
      );

      const user = await findUserById(userId);
      const token = signToken(userId);
      safeAudit({
        actorUserId: userId,
        actorRole: user.role,
        eventType: "auth.webauthn.login",
        status: "success",
        entityType: "user",
        entityId: userId,
        summary: "User signed in with biometric credential.",
        requestMethod: req.method,
        requestPath: req.originalUrl || req.path,
        requestIp: requestIp(req),
      });

      return res.json({
        token,
        user: mapUser(user, { includeBankDetails: true }),
      });
    })
  );

  return { bootstrapSchema };
}

module.exports = { registerWebAuthnRoutes };
