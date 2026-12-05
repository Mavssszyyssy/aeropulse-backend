const dotenv = require("dotenv");
const path = require("node:path");

const backendDirectory = path.resolve(__dirname, "../..");
const envFiles = [path.join(backendDirectory, ".env")];
if (!process.env.VERCEL && !["production", "test"].includes(process.env.NODE_ENV)) {
  envFiles.unshift(path.join(backendDirectory, ".env.local"));
}
dotenv.config({ path: envFiles });

const DEFAULT_CORS_ORIGINS = [
  "http://localhost:3000",
  "http://127.0.0.1:3000",
  "http://localhost:5000",
  "http://127.0.0.1:5000",
  "http://localhost:5001",
  "http://127.0.0.1:5001",
  "http://localhost:8081",
  "http://127.0.0.1:8081",
  "http://localhost:19006",
  "http://127.0.0.1:19006",
];

const parseCorsOrigins = (value = "") => {
  if (!value || !String(value).trim()) {
    return [];
  }
  return String(value)
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
};

// A configured HTTPS site may be opened with or without `www`. Accept only
// that paired hostname, never arbitrary preview or third-party domains.
const expandWebsiteAliases = (origins = []) => {
  const allowed = new Set(origins);
  origins.forEach((origin) => {
    try {
      const url = new URL(origin);
      if (url.protocol !== "https:") return;
      const hostname = url.hostname.startsWith("www.")
        ? url.hostname.slice(4)
        : `www.${url.hostname}`;
      allowed.add(`${url.protocol}//${hostname}${url.port ? `:${url.port}` : ""}`);
    } catch (_error) {
      // Invalid values remain excluded by the normal CORS check.
    }
  });
  return Array.from(allowed);
};

const isPrivateLanOrigin = (origin = "") =>
  /^https?:\/\/(?:(?:localhost|127\.0\.0\.1)|(?:10\.)|(?:192\.168\.)|(?:172\.(?:1[6-9]|2\d|3[01])\.))[^/]*$/i.test(
    origin,
  );

const buildCorsOrigin = () => {
  const configuredOrigins = expandWebsiteAliases(
    parseCorsOrigins(process.env.CORS_ORIGIN),
  );
  return (origin, callback) => {
    if (!origin) return callback(null, true);
    if (
      configuredOrigins.includes(origin) ||
      DEFAULT_CORS_ORIGINS.includes(origin) ||
      isPrivateLanOrigin(origin)
    ) {
      return callback(null, origin);
    }
    return callback(new Error(`CORS origin not allowed: ${origin}`));
  };
};

// Keep test and live credentials deliberately separate. A generic
// PAYMONGO_SECRET_KEY is supported for older deployments, but explicit
// PAYMONGO_TEST_SECRET_KEY / PAYMONGO_LIVE_SECRET_KEY always wins for the
// selected mode so a stale key cannot silently send a test checkout to live.
const paymongoMode = String(process.env.PAYMONGO_MODE || "").trim().toLowerCase();
const resolvePaymongoSecretKey = () => {
  if (paymongoMode === "test") {
    return process.env.PAYMONGO_TEST_SECRET_KEY || process.env.PAYMONGO_SECRET_KEY || "";
  }
  if (paymongoMode === "live") {
    return process.env.PAYMONGO_LIVE_SECRET_KEY || process.env.PAYMONGO_SECRET_KEY || "";
  }
  return (
    process.env.PAYMONGO_SECRET_KEY ||
    process.env.PAYMONGO_TEST_SECRET_KEY ||
    process.env.PAYMONGO_LIVE_SECRET_KEY ||
    ""
  );
};

// Keep Xendit test and live credentials separate. The default mode stays test
// so enabling Xendit cannot silently start real transactions.
const xenditMode = String(process.env.XENDIT_MODE || "test").trim().toLowerCase();
const resolveXenditSecretKey = () => {
  if (xenditMode === "live") {
    return process.env.XENDIT_LIVE_SECRET_KEY || "";
  }
  if (xenditMode === "test") return process.env.XENDIT_TEST_SECRET_KEY || "";
  return "";
};

const boundedTimeout = (value, fallback, minimum, maximum) => {
  const parsed = Number(value);
  const resolved = Number.isFinite(parsed) ? parsed : fallback;
  return Math.min(Math.max(resolved, minimum), maximum);
};

const env = {
  nodeEnv: process.env.NODE_ENV || "development",
  host: process.env.HOST || "0.0.0.0",
  port: process.env.PORT || 5000,
  mongoUri: process.env.MONGODB_URI || "mongodb://127.0.0.1:27017/aeropulse",
  mongoDirectHosts: process.env.MONGODB_DIRECT_HOSTS || "",
  mongoReplicaSet: process.env.MONGODB_REPLICA_SET || "",
  jwtSecret: process.env.JWT_SECRET || "dev-secret",
  corsOrigin: buildCorsOrigin(),
  frontendUrl: process.env.FRONTEND_URL || "http://localhost:3000",
  backendPublicUrl: process.env.BACKEND_PUBLIC_URL || process.env.PAYMONGO_RETURN_BASE_URL || "",
  mobileUrlScheme: process.env.MOBILE_URL_SCHEME || "coldair",
  paymongoMode,
  paymongoSecretKey: resolvePaymongoSecretKey(),
  paymongoWebhookSecret: process.env.PAYMONGO_WEBHOOK_SECRET || "",
  paymongoApiBaseUrl: process.env.PAYMONGO_API_BASE_URL || "https://api.paymongo.com",
  paymongoTimeoutMs: boundedTimeout(process.env.PAYMONGO_TIMEOUT_MS, 15000, 3000, 30000),
  paymentProvider: String(process.env.PAYMENT_PROVIDER || "paymongo").trim().toLowerCase(),
  xenditMode,
  xenditSecretKey: resolveXenditSecretKey(),
  xenditWebhookToken: process.env.XENDIT_WEBHOOK_TOKEN || "",
  xenditApiBaseUrl: process.env.XENDIT_API_BASE_URL || "https://api.xendit.co",
  xenditTimeoutMs: boundedTimeout(process.env.XENDIT_TIMEOUT_MS, 15000, 3000, 30000),
  openAiApiKey: process.env.OPENAI_API_KEY || "",
  openAiModel: process.env.OPENAI_MODEL || "gpt-5.6-terra",
  openAiReasoningEffort: process.env.OPENAI_REASONING_EFFORT || "none",
  openAiBaseUrl: process.env.OPENAI_BASE_URL || "https://api.openai.com/v1",
  openAiTimeoutMs: boundedTimeout(process.env.OPENAI_TIMEOUT_MS, 20000, 1000, 22000),
  openAiMaxRetries: Math.min(1, Math.max(0, Number(process.env.OPENAI_MAX_RETRIES || 0))),
  openAiMaxOutputTokens: boundedTimeout(process.env.OPENAI_MAX_OUTPUT_TOKENS, 3200, 200, 5000),
  otpTtlMinutes: Number(process.env.OTP_TTL_MINUTES || 5),
  otpResendCooldownSeconds: Number(process.env.OTP_RESEND_COOLDOWN_SECONDS || 60),
  otpRequestWindowMinutes: Number(process.env.OTP_REQUEST_WINDOW_MINUTES || 15),
  otpMaxRequestsPerWindow: Number(process.env.OTP_MAX_REQUESTS_PER_WINDOW || 5),
  otpMaxAttempts: Number(process.env.OTP_MAX_ATTEMPTS || 5),
  googleClientId: process.env.GOOGLE_CLIENT_ID || "",
  googleClientSecret: process.env.GOOGLE_CLIENT_SECRET || "",
  googleRedirectUri:
    process.env.GOOGLE_REDIRECT_URI ||
    "http://localhost:5000/api/auth/google/callback",
  smtpHost: process.env.SMTP_HOST || "",
  smtpPort: Number(process.env.SMTP_PORT || 587),
  smtpSecure:
    String(process.env.SMTP_SECURE || "false").toLowerCase() === "true",
  smtpUser: process.env.SMTP_USER || "",
  smtpPass: process.env.SMTP_PASS || "",
  smtpFrom: process.env.SMTP_FROM || "",
  resendApiKey: process.env.RESEND_API_KEY || "",
  resendFromEmail: process.env.RESEND_FROM_EMAIL || "",
  accountDeleteMode: process.env.ACCOUNT_DELETE_MODE || "soft",
  serviceCatalogJson: process.env.SERVICE_CATALOG_JSON || "",
  cronSecret: process.env.CRON_SECRET || "",
};

module.exports = env;
