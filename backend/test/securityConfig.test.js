"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const {
  isWeakSecret,
  normalizeLocalNpmStartEnv,
  resolveAppSecrets,
  parseAllowedOrigins,
  createCorsOptions,
  PRODUCTION_FRONTEND_ORIGIN,
  LOCAL_DEV_ORIGINS,
} = require("../lib/securityConfig");

test("rejects known weak and short secrets", () => {
  assert.equal(isWeakSecret("your_super_secret_key_here"), true);
  assert.equal(isWeakSecret("short"), true);
  assert.equal(isWeakSecret("a-sufficiently-long-production-secret"), false);
});

test("npm start with production + template JWT_SECRET downgrades to development", () => {
  const env = {
    NODE_ENV: "production",
    npm_lifecycle_event: "start",
    JWT_SECRET: "your_super_secret_key_here",
  };
  const result = normalizeLocalNpmStartEnv(env);
  assert.equal(result.changed, true);
  assert.equal(env.NODE_ENV, "development");
});

test("npm start keeps production when secrets are strong", () => {
  const env = {
    NODE_ENV: "production",
    npm_lifecycle_event: "start",
    JWT_SECRET: "production-jwt-secret-value",
    OTP_SECRET: "production-otp-secret-value",
    PASSWORD_RESET_SECRET: "production-reset-secret-value",
  };
  const result = normalizeLocalNpmStartEnv(env);
  assert.equal(result.changed, false);
  assert.equal(env.NODE_ENV, "production");
});

test("plain node server.js does not auto-downgrade production", () => {
  const env = {
    NODE_ENV: "production",
    JWT_SECRET: "your_super_secret_key_here",
  };
  const result = normalizeLocalNpmStartEnv(env);
  assert.equal(result.changed, false);
  assert.equal(env.NODE_ENV, "production");
});

test("production requires strong JWT, OTP, and password-reset secrets", () => {
  assert.throws(
    () =>
      resolveAppSecrets({
        NODE_ENV: "production",
        JWT_SECRET: "your_super_secret_key_here",
      }),
    /JWT_SECRET/
  );

  const secrets = resolveAppSecrets({
    NODE_ENV: "production",
    JWT_SECRET: "production-jwt-secret-value",
    OTP_SECRET: "production-otp-secret-value",
    PASSWORD_RESET_SECRET: "production-reset-secret-value",
  });

  assert.equal(secrets.jwtSecret, "production-jwt-secret-value");
  assert.equal(secrets.otpSecret, "production-otp-secret-value");
  assert.equal(secrets.passwordResetSecret, "production-reset-secret-value");
});

test("development falls back to labeled local secrets instead of legacy defaults", () => {
  const secrets = resolveAppSecrets({ NODE_ENV: "development" });
  assert.match(secrets.jwtSecret, /development-only-jwt-secret/);
  assert.notEqual(secrets.jwtSecret, "your_super_secret_key_here");
});

test("production CORS allowlist always includes PRODUCTION_FRONTEND_ORIGIN", () => {
  const origins = parseAllowedOrigins({
    NODE_ENV: "production",
    FRONTEND_URL: "https://clinic.example",
  });
  assert.ok(origins.includes(PRODUCTION_FRONTEND_ORIGIN));
  assert.ok(origins.includes("https://clinic.example"));
});

test("CORS allowlist unions FRONTEND_URL and CORS_ORIGINS", () => {
  assert.deepEqual(
    parseAllowedOrigins({
      NODE_ENV: "production",
      FRONTEND_URL: "https://clinic.example",
      CORS_ORIGINS: "https://a.example, https://b.example",
    }),
    ["https://a.example", "https://b.example", "https://clinic.example", PRODUCTION_FRONTEND_ORIGIN]
  );

  assert.deepEqual(
    parseAllowedOrigins({
      NODE_ENV: "production",
      CORS_ORIGINS: "https://a.example, https://b.example",
    }),
    ["https://a.example", "https://b.example", PRODUCTION_FRONTEND_ORIGIN]
  );

  assert.deepEqual(
    parseAllowedOrigins({
      NODE_ENV: "production",
      FRONTEND_URL: "https://clinic.example/reset-password",
    }),
    ["https://clinic.example", PRODUCTION_FRONTEND_ORIGIN]
  );

  assert.deepEqual(
    parseAllowedOrigins({
      NODE_ENV: "production",
      FRONTEND_URL: "https://clinic.example/",
    }),
    ["https://clinic.example", PRODUCTION_FRONTEND_ORIGIN]
  );
});

test("API FRONTEND_URL still allows the production web origin", () => {
  const origins = parseAllowedOrigins({
    NODE_ENV: "production",
    FRONTEND_URL: "https://dentasync-hg2x.onrender.com",
  });
  assert.ok(origins.includes("https://dentasync-hg2x.onrender.com"));
  assert.ok(origins.includes(PRODUCTION_FRONTEND_ORIGIN));

  const options = createCorsOptions({
    NODE_ENV: "production",
    FRONTEND_URL: "https://dentasync-hg2x.onrender.com",
  });

  let allowed;
  options.origin(PRODUCTION_FRONTEND_ORIGIN, (_err, value) => {
    allowed = value;
  });
  assert.equal(allowed, true);

  options.origin("https://evil.example", (_err, value) => {
    allowed = value;
  });
  assert.equal(allowed, false);

  const clinicOptions = createCorsOptions({
    NODE_ENV: "production",
    FRONTEND_URL: "https://clinic.example",
  });
  clinicOptions.origin("https://clinic.example", (_err, value) => {
    allowed = value;
  });
  assert.equal(allowed, true);
  clinicOptions.origin("https://evil.example", (_err, value) => {
    allowed = value;
  });
  assert.equal(allowed, false);
});

test("development CORS allowlist includes LOCAL_DEV_ORIGINS", () => {
  assert.deepEqual(parseAllowedOrigins({ NODE_ENV: "development" }), LOCAL_DEV_ORIGINS);

  const merged = parseAllowedOrigins({
    NODE_ENV: "development",
    FRONTEND_URL: "https://preview.example",
  });
  assert.ok(merged.includes("https://preview.example"));
  for (const origin of LOCAL_DEV_ORIGINS) {
    assert.ok(merged.includes(origin));
  }
});
