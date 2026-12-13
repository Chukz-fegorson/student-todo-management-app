/**
 * Authentication and current-user profile routes.
 *
 * Endpoints:
 *   POST /auth/register
 *   POST /auth/login
 *   POST /auth/forgot-password
 *   POST /auth/reset-password
 *   GET  /me
 *   PUT  /me
 */

const crypto = require("node:crypto");
const bcrypt = require("bcryptjs");

function registerAuthRoutes(deps) {
  const {
    app,
    asyncRoute,
    auth,
    normalizeText,
    normalizeOptionalText,
    normalizeEmail,
    normalizeRole,
    ROLE,
    buildAuthRateLimitKey,
    getAuthRateLimitState,
    rejectTooManyAttempts,
    recordAuthFailure,
    clearAuthFailures,
    validatePrivilegedSignupKey,
    requestIp,
    pool,
    makeId,
    makeParentLinkCode,
    nowIso,
    findUserById,
    signToken,
    safeAudit,
    mapUser,
    hashResetToken,
    RESET_PASSWORD_TOKEN_TTL_MINUTES,
    AUTH_DEBUG_RESET,
    APP_BASE_URL,
    isUnder18Dob,
  } = deps;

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
      const dateOfBirth = normalizeOptionalText(req.body.dateOfBirth || req.body.dob);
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
            state_name, lga_name, grade_level, date_of_birth, parent_link_code, address_line, created_at
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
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
          dateOfBirth,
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
}

module.exports = { registerAuthRoutes };
