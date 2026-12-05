const env = require("../config/env");

class XenditError extends Error {
  constructor(message, { status = 500, details = null } = {}) {
    super(message);
    this.name = "XenditError";
    this.status = status;
    this.details = details;
  }
}

const configurationError = () => {
  if (!["test", "live"].includes(env.xenditMode)) {
    return "XENDIT_MODE must be set to test or live.";
  }
  if (!env.xenditSecretKey) {
    const keyName = env.xenditMode === "live" ? "XENDIT_LIVE_SECRET_KEY" : "XENDIT_TEST_SECRET_KEY";
    return `${keyName} is not configured on the backend.`;
  }
  if (!env.xenditWebhookToken) {
    return "XENDIT_WEBHOOK_TOKEN is not configured on the backend.";
  }
  if (!env.xenditApiBaseUrl) return "XENDIT_API_BASE_URL is not configured on the backend.";
  return "";
};

const isConfigured = () => !configurationError();

const requestXendit = async (path, { method = "GET", body } = {}) => {
  const configurationIssue = configurationError();
  if (configurationIssue) throw new XenditError(configurationIssue, { status: 500 });

  const controller = new AbortController();
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, env.xenditTimeoutMs);

  let response;
  try {
    response = await fetch(`${String(env.xenditApiBaseUrl).replace(/\/+$/, "")}${path}`, {
      method,
      headers: {
        Accept: "application/json",
        Authorization: `Basic ${Buffer.from(`${env.xenditSecretKey}:`).toString("base64")}`,
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
  } catch (_error) {
    throw new XenditError(
      timedOut
        ? "Xendit did not respond in time. Please try the payment again."
        : "Unable to reach Xendit. Please try again shortly.",
      { status: 503 },
    );
  } finally {
    clearTimeout(timeout);
  }

  let payload = {};
  try {
    payload = await response.json();
  } catch (_error) {
    payload = {};
  }

  if (!response.ok) {
    const message = payload?.message || payload?.error_code || "Xendit request failed.";
    throw new XenditError(String(message).slice(0, 300), {
      status: response.status,
      details: payload,
    });
  }

  return payload;
};

const normalizeXenditChannel = (paymentMethod) => {
  const method = String(paymentMethod || "").trim().toLowerCase();
  if (method === "gcash") return ["GCASH"];
  if (["card", "credit"].includes(method)) return ["CARDS"];
  if (["online", "maya", "paymaya"].includes(method)) return ["GCASH", "CARDS"];
  throw new XenditError("Choose GCash or card to pay with Xendit.", { status: 400 });
};

const createPaymentSession = async ({ order, successUrl, cancelUrl }) => {
  const amount = Number(order?.totalAmount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new XenditError("The order total is invalid for Xendit checkout.", { status: 400 });
  }
  const referenceId = String(order.orderCode || order._id || order.id || "").trim();
  if (!referenceId || referenceId.length > 64) {
    throw new XenditError("The order reference is invalid for Xendit checkout.", { status: 400 });
  }
  for (const url of [successUrl, cancelUrl]) {
    try {
      if (new URL(url).protocol !== "https:") throw new Error("HTTPS required");
    } catch (_error) {
      throw new XenditError("Xendit return URLs must use HTTPS.", { status: 500 });
    }
  }

  const payload = {
    reference_id: referenceId,
    session_type: "PAY",
    mode: "PAYMENT_LINK",
    amount: Math.round(amount * 100) / 100,
    currency: "PHP",
    country: "PH",
    locale: "en",
    description: `AeroPulse order ${referenceId}`.slice(0, 1000),
    allowed_payment_channels: normalizeXenditChannel(order.paymentMethod),
    success_return_url: successUrl,
    cancel_return_url: cancelUrl,
    metadata: {
      order_id: String(order._id || order.id || ""),
      order_code: referenceId,
    },
  };

  const raw = await requestXendit("/sessions", { method: "POST", body: payload });
  const sessionId = String(raw?.payment_session_id || raw?.data?.payment_session_id || "").trim();
  const checkoutUrl = String(raw?.payment_link_url || raw?.data?.payment_link_url || "").trim();
  if (!sessionId || !checkoutUrl) {
    throw new XenditError("Xendit did not return a hosted checkout session.", {
      status: 502,
      details: raw,
    });
  }
  let parsedUrl;
  try {
    parsedUrl = new URL(checkoutUrl);
  } catch (_error) {
    throw new XenditError("Xendit returned an invalid hosted checkout URL.", { status: 502 });
  }
  if (parsedUrl.protocol !== "https:") {
    throw new XenditError("Xendit returned an insecure hosted checkout URL.", { status: 502 });
  }

  return {
    id: sessionId,
    checkoutUrl,
    status: String(raw?.status || raw?.data?.status || "ACTIVE").toLowerCase(),
    expiresAt: raw?.expires_at || raw?.data?.expires_at || null,
    raw,
  };
};

const getPaymentSession = async (sessionId) => {
  const normalizedId = String(sessionId || "").trim();
  if (!normalizedId) throw new XenditError("Xendit payment session ID is required.", { status: 400 });
  return requestXendit(`/sessions/${encodeURIComponent(normalizedId)}`);
};

const verifyWebhookToken = (providedToken) => {
  const expected = String(env.xenditWebhookToken || "");
  const provided = String(providedToken || "");
  if (!expected) throw new XenditError("XENDIT_WEBHOOK_TOKEN is not configured on the backend.", { status: 503 });
  const expectedBuffer = Buffer.from(expected, "utf8");
  const providedBuffer = Buffer.from(provided, "utf8");
  if (
    !provided ||
    expectedBuffer.length !== providedBuffer.length ||
    !require("node:crypto").timingSafeEqual(expectedBuffer, providedBuffer)
  ) {
    throw new XenditError("Invalid Xendit webhook token.", { status: 401 });
  }
  return true;
};

module.exports = {
  XenditError,
  createPaymentSession,
  getPaymentSession,
  isConfigured,
  getConfigurationError: configurationError,
  normalizeXenditChannel,
  verifyWebhookToken,
};
