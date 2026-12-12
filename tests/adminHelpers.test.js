import assert from "node:assert/strict";
import test from "node:test";
import crypto from "node:crypto";

import {
  generateSecureKey,
  hashSignupKey,
} from "../server/adminRoutes.js";

test("generateSecureKey produces keys of the requested length using allowed characters", () => {
  const key = generateSecureKey(32);
  assert.equal(key.length, 32);
  assert.match(key, /^[A-Za-z0-9]+$/);
});

test("generateSecureKey returns different values on successive calls", () => {
  const a = generateSecureKey(32);
  const b = generateSecureKey(32);
  assert.notEqual(a, b);
});

test("hashSignupKey returns a deterministic sha256 hex digest", () => {
  const input = "test-key-123";
  const expected = crypto.createHash("sha256").update(input).digest("hex");
  assert.equal(hashSignupKey(input), expected);
});
