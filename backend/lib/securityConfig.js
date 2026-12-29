"use strict";

const WEAK_SECRET_VALUES = new Set([
  "your_super_secret_key_here",
  "your_fallback_jwt_secret",
  "secret",
  "jwt_secret",
  "changeme",
  "password",
  "development-only-otp-secret",
  "development-only-password-reset-secret",
]);

function isProductionLike(env = process.env) {
  const nodeEnv = String(env.NODE_ENV || "").toLowerCase();
  return nodeEnv === "production" || env.FORCE_SECURE_SECRETS === "true";
}

function isWeakSecret(value) {
  if (value == null) return true;
  const trimmed = String(value).trim();
  if (!trimmed) return true;
  if (trimmed.length < 16) return true;
  return WEAK_SECRET_VALUES.has(trimmed.toLowerCase());
}

/**
 * Some Windows npm versions set NODE_ENV=production for `npm start`. Combined with a
 * template JWT_SECRET like "your_super_secret_key_here" (≥16 chars but still weak),
 * the process throws during require() and the terminal looks like it "does nothing".
 * Downgrade to development for local npm lifecycle scripts when secrets are weak.
 * Mutates and returns env.
 */
function normalizeLocalNpmStartEnv(env = process.env) {
  const lifecycle = String(env.npm_lifecycle_event || "");
  const isNpmStartScript = lifecycle === "start" || lifecycle === "start:backend";
  if (!isNpmStartScript) {
    return { env, changed: false };
  }
  if (!isProductionLike(env)) {
    return { env, changed: false };
  }
  if (env.FORCE_SECURE_SECRETS === "true") {
    return { env, changed: false };
  }

  const jwtSecret = env.JWT_SECRET;
  const otpSecret = env.OTP_SECRET || env.JWT_SECRET;
  const passwordResetSecret =
    env.PASSWORD_RESET_SECRET || env.OTP_SECRET || env.JWT_SECRET;
  const hasStrongSecrets =
    !isWeakSecret(jwtSecret) &&
    !isWeakSecret(otpSecret) &&
    !isWeakSecret(passwordResetSecret);

  if (hasStrongSecrets) {
    return { env, changed: false };
  }

  env.NODE_ENV = "development";
  return { env, changed: true };
}

/**
 * Resolve JWT / OTP / password-reset secrets with production-safe rules.
 * Development may use labeled local fallbacks; production must set real env vars.
 */
function resolveAppSecrets(env = process.env) {
  const production = isProductionLike(env);
  const jwtSecret = env.JWT_SECRET;
  const otpSecret = env.OTP_SECRET || env.JWT_SECRET;
  const passwordResetSecret = env.PASSWORD_RESET_SECRET || env.OTP_SECRET || env.JWT_SECRET;

  if (production) {
    if (isWeakSecret(jwtSecret)) {
      throw new Error(
        "JWT_SECRET must be set to a strong secret (16+ characters) in production."
      );
    }
    if (isWeakSecret(otpSecret)) {
      throw new Error(
        "OTP_SECRET must be set to a strong secret (16+ characters) in production."
      );
    }
    if (isWeakSecret(passwordResetSecret)) {
      throw new Error(
        "PASSWORD_RESET_SECRET must be set to a strong secret (16+ characters) in production."
      );
    }
    return {
      jwtSecret: String(jwtSecret).trim(),
      otpSecret: String(otpSecret).trim(),
      passwordResetSecret: String(passwordResetSecret).trim(),
    };
  }

  const resolvedJwt = !isWeakSecret(jwtSecret)
    ? String(jwtSecret).trim()
    : "development-only-jwt-secret-change-me";
  const resolvedOtp = !isWeakSecret(otpSecret)
    ? String(otpSecret).trim()
    : "development-only-otp-secret-change-me";
  const resolvedReset = !isWeakSecret(passwordResetSecret)
    ? String(passwordResetSecret).trim()
    : "development-only-password-reset-secret-change-me";

  if (isWeakSecret(jwtSecret) || isWeakSecret(otpSecret) || isWeakSecret(passwordResetSecret)) {
    console.warn(
      "⚠️ Using development-only auth secrets. Set JWT_SECRET, OTP_SECRET, and PASSWORD_RESET_SECRET before deploying."
    );
  }

  return {
    jwtSecret: resolvedJwt,
    otpSecret: resolvedOtp,
    passwordResetSecret: resolvedReset,
  };
}

/**
 * Normalize a browser origin string from FRONTEND_URL / CORS_ORIGINS.
 * Accepts full URLs (with path) and strips path/query so Origin matching works.
 */
function normalizeOrigin(value) {
  const trimmed = String(value || "").trim();
  if (!trimmed) {
    return null;
  }

  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return null;
    }
    return url.origin;
  } catch {
    // Already an origin-like value without a path (e.g. https://clinic.example).
    return trimmed.replace(/\/$/, "") || null;
  }
}

const PRODUCTION_FRONTEND_ORIGIN = "https://dentasync-web.onrender.com";

const LOCAL_DEV_ORIGINS = [
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "http://localhost:3000",
  "http://127.0.0.1:3000",
];

const CORS_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];

const CORS_ALLOWED_HEADERS = [
  "Authorization",
  "Content-Type",
  "Accept",
  "X-DentaSync-Branch",
];

const CORS_EXPOSED_HEADERS = ["Content-Disposition"];

function splitOriginList(raw) {
  return String(raw || "")
    .split(",")
    .map((value) => normalizeOrigin(value))
    .filter(Boolean);
}

function parseAllowedOrigins(env = process.env) {
  const origins = [...splitOriginList(env.CORS_ORIGINS), ...splitOriginList(env.FRONTEND_URL)];

  if (isProductionLike(env)) {
    // Always allow the production SPA, even when FRONTEND_URL is the API host.
    origins.push(PRODUCTION_FRONTEND_ORIGIN);
  } else {
    origins.push(...LOCAL_DEV_ORIGINS);
  }

  return [...new Set(origins)];
}

function createCorsOptions(env = process.env) {
  const allowedOrigins = parseAllowedOrigins(env);
  const production = isProductionLike(env);

  if (production && allowedOrigins.length === 0) {
    throw new Error(
      "FRONTEND_URL or CORS_ORIGINS must list at least one browser origin in production."
    );
  }

  return {
    origin(origin, callback) {
      // Non-browser clients (curl, server-to-server, same-origin) often omit Origin.
      if (!origin) {
        return callback(null, true);
      }
      if (allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      if (!production && allowedOrigins.length === 0) {
        return callback(null, true);
      }
      return callback(null, false);
    },
    credentials: true,
    methods: CORS_METHODS,
    allowedHeaders: CORS_ALLOWED_HEADERS,
    exposedHeaders: CORS_EXPOSED_HEADERS,
    optionsSuccessStatus: 204,
    preflightContinue: false,
    allowedOrigins,
  };
}

function applySecurityHeaders(req, res, next) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-XSS-Protection", "0");
  res.setHeader(
    "Permissions-Policy",
    "camera=(), microphone=(), geolocation=(), payment=()"
  );
  if (String(process.env.NODE_ENV || "").toLowerCase() === "production") {
    res.setHeader("Strict-Transport-Security", "max-age=15552000; includeSubDomains");
  }
  next();
}

module.exports = {
  WEAK_SECRET_VALUES,
  PRODUCTION_FRONTEND_ORIGIN,
  LOCAL_DEV_ORIGINS,
  CORS_METHODS,
  CORS_ALLOWED_HEADERS,
  CORS_EXPOSED_HEADERS,
  isProductionLike,
  isWeakSecret,
  normalizeLocalNpmStartEnv,
  resolveAppSecrets,
  normalizeOrigin,
  parseAllowedOrigins,
  createCorsOptions,
  applySecurityHeaders,
};
