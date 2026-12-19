const bcrypt = require("bcryptjs");
const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");
const User = require("../models/User");
const { validatePersonName } = require("../domain/personNameValidation");
const { validateAccountSuffix } = require("../domain/accountSuffix");
const OtpRequest = require("../models/OtpRequest");
const { signUserAccessToken } = require("../utils/token");
const env = require("../config/env");
const { BRANCHES } = require("../domain/branchRouting");
const { resolveConfiguredBranch } = require("../services/branchCoverageService");
const {
  duplicateIdentityMessage,
} = require("../utils/optionalIdentity");
const {
  OTP_ACTION_CHANNELS,
  OTP_RESEND_COOLDOWN_SECONDS,
  OTP_TTL_MINUTES,
  createEmailVerification,
  isValidEmail,
  normalizeEmail,
  verifyEmailCode,
} = require("../services/emailVerificationService");
const {
  mergeClientRegistrationProgress,
} = require("../domain/registrationProgress");
const {
  getPasswordIdentity,
  validateAccountPassword,
} = require("../domain/passwordStrength");
const { isValidEmailFormat, validateEmailAddress } = require("../services/emailDomainPolicyService");
const {
  SHARED_DEMO_EMAIL,
  canUseSharedDemoEmail,
} = require("../domain/demoStaffPolicy");

const LOGIN_MAX_ATTEMPTS = 5;
const LOGIN_LOCKOUT_MS = 15 * 60 * 1000;
const BARE_EMAIL_DOMAIN_PATTERN = /^[a-z0-9][a-z0-9.-]*\.(?:com|net|org|edu|gov|ph|co|io|app|dev|info|biz)$/i;
const ACCOUNT_LOGIN_ID_PATTERN = /^[a-z0-9._+-]{2,64}$/i;

const markAuthActivity = (req, user, action, description, timestamp) => {
  req.auditActivity = {
    actor: user, action, description, timestamp,
    entityType: "user", entityId: user._id,
  };
};

// Logout is also used to clear unauthenticated registration drafts. Only a
// current, verified bearer session can identify an actual signing-out user.
const logoutActor = async (req) => {
  const authorization = req.headers?.authorization || "";
  if (!authorization.startsWith("Bearer ")) return null;
  try {
    const payload = jwt.verify(authorization.slice(7), env.jwtSecret);
    if (!payload.sub || !payload.role || payload.purpose || payload.recovery) return null;
    const user = await User.findById(payload.sub).select("role accountStatus isDeleted assignedBranch activeBranch security.sessionVersion");
    if (!user || user.isDeleted || ["disabled", "deleted"].includes(user.accountStatus)
      || payload.role !== user.role
      || Number(payload.securityVersion || 0) !== Number(user.security?.sessionVersion || 0)) return null;
    return user;
  } catch (_error) {
    return null;
  }
};

const respondWithLoginLockout = (res, lockoutUntil) => res.status(429).json({
  code: "LOGIN_LOCKED",
  message: "Too many failed attempts. Try again later.",
  retryAfterSeconds: Math.max(1, Math.ceil((lockoutUntil.getTime() - Date.now()) / 1000)),
});

const recordFailedLogin = async (user) => {
  user.failedLoginAttempts = Number(user.failedLoginAttempts || 0) + 1;
  const isLocked = user.failedLoginAttempts >= LOGIN_MAX_ATTEMPTS;
  if (isLocked) {
    user.lockoutUntil = new Date(Date.now() + LOGIN_LOCKOUT_MS);
    user.failedLoginAttempts = 0;
  }
  await user.save();
  return isLocked;
};

const isReservedSharedDemoEmail = (email = "") => normalizeEmail(email) === SHARED_DEMO_EMAIL;
const normalizeIdentifier = (value = "") => String(value).trim().toLowerCase();
const recoveryIdentifierError = (identifier) => {
  if (!identifier) return "Enter your email address or unique account login ID.";
  if (identifier.includes("@")) return isValidEmailFormat(identifier) ? "" : "Enter a valid email address.";
  if (BARE_EMAIL_DOMAIN_PATTERN.test(identifier)) return "Enter a full email address with @, or use your account login ID.";
  return ACCOUNT_LOGIN_ID_PATTERN.test(identifier) ? "" : "Account login IDs cannot contain spaces or unsupported characters.";
};
const { canonicalizePhMobile, isValidPhMobile, resolveDeliveryPhone, withDeliveryPhones } = require("../utils/phMobile");
const { validatePostalCodeForAddress } = require("../utils/postalCodeValidation");
const { validateHumanText } = require("../domain/textFieldValidation");
const signRegistrationVerificationToken = ({ email = "" }) =>
  jwt.sign(
    {
      purpose: "registration_verification",
      email: normalizeEmail(email),
    },
    env.jwtSecret,
    { expiresIn: `${OTP_TTL_MINUTES}m` },
  );

const findAccountByIdentifier = async (identifier = "") => {
  const normalizedIdentifier = normalizeIdentifier(identifier);
  if (!normalizedIdentifier) return { user: null, ambiguous: false };
  const normalizedPhone = canonicalizePhMobile(identifier);
  const uniqueConditions = [
    { alias: normalizedIdentifier },
    { username: normalizedIdentifier },
  ];
  if (isValidPhMobile(normalizedPhone)) uniqueConditions.push({ phone: normalizedPhone });
  const uniqueUser = await User.findOne({ $or: uniqueConditions });
  if (uniqueUser) return { user: uniqueUser, ambiguous: false };
  if (!isValidEmail(normalizedIdentifier)) return { user: null, ambiguous: false };
  const emailUsers = await User.find({ email: normalizedIdentifier }).limit(2);
  return {
    user: emailUsers.length === 1 ? emailUsers[0] : null,
    ambiguous: emailUsers.length > 1,
  };
};

const resolvePasswordRecoveryAccount = async ({ identifier = "", accountLoginId = "" } = {}) => {
  const normalizedIdentifier = normalizeIdentifier(identifier);
  if (normalizedIdentifier !== SHARED_DEMO_EMAIL) {
    return findAccountByIdentifier(normalizedIdentifier);
  }

  const normalizedAccountLoginId = normalizeIdentifier(accountLoginId);
  if (!normalizedAccountLoginId || normalizedAccountLoginId === SHARED_DEMO_EMAIL) {
    return { user: null, ambiguous: true, requiresAccountLoginId: true };
  }

  const user = await User.findOne({
    $or: [
      { alias: normalizedAccountLoginId },
      { username: normalizedAccountLoginId },
    ],
  });
  if (
    !user ||
    normalizeEmail(user.email) !== SHARED_DEMO_EMAIL ||
    !canUseSharedDemoEmail(user, SHARED_DEMO_EMAIL)
  ) {
    return { user: null, ambiguous: false, invalidAccountLoginId: true };
  }
  return { user, ambiguous: false };
};

/**
 * PRIMARY CONTROLLERS
 */
const requestOtp = async (req, res) => {
  const { action, channel, email } = req.body;

  if (!action || !channel) {
    return res
      .status(400)
      .json({ message: "Action and channel are required." });
  }
  if (channel !== "email") {
    return res.status(400).json({ message: "Use email verification." });
  }
  if (action !== "register_email" || !OTP_ACTION_CHANNELS[action]?.includes(channel)) {
    return res.status(400).json({ message: "This verification request is not supported." });
  }
  if (channel === "email" && !isValidEmail(email)) {
    return res.status(400).json({ message: "A valid email address is required for email verification." });
  }
  if (action === "register_email") {
    const emailValidation = await validateEmailAddress(email);
    if (!emailValidation.ok) {
      return res.status(400).json({ message: emailValidation.message });
    }
  }
  if (action === "register_email" && isReservedSharedDemoEmail(email)) {
    return res.status(409).json({ message: "This email address is reserved for approved demo staff accounts." });
  }

  // 1. Validation for specific actions
  if (action === "register_email" && !email) {
    return res.status(400).json({ message: "Email required." });
  }
  // 2. Uniqueness checks
  if (
    action === "register_email" &&
    (await User.findOne({ email: normalizeEmail(email) }))
  ) {
    return res.status(409).json({ message: "Email already exists." });
  }

  try {
    const { otpRequest } = await createEmailVerification({
      email,
      action,
    });

    return res.json({
      message: "Code sent successfully.",
      expiresAt: otpRequest.expiresAt,
      resendAvailableAt: new Date(otpRequest.requestedAt.getTime() + OTP_RESEND_COOLDOWN_SECONDS * 1000),
    });
  } catch (err) {
    console.error("[EMAIL VERIFICATION] Request failed:", err?.message || err);
    const isRateLimit = Number(err.status) === 429;
    return res.status(isRateLimit ? 429 : 503).json({
      message: isRateLimit
        ? err.message
        : "Email verification could not be sent right now. Please try again later.",
      retryAfterSeconds: err.retryAfterSeconds || undefined,
    });
  }
};

const verifyOtp = async (req, res) => {
  const { action, channel, email, code } = req.body;

  if (
    action !== "register_email"
    || !OTP_ACTION_CHANNELS[action]?.includes(channel)
    || !isValidEmail(email)
  ) {
    return res.status(400).json({ message: "A supported email verification request is required." });
  }
  const emailValidation = await validateEmailAddress(email);
  if (!emailValidation.ok) {
    return res.status(400).json({ message: emailValidation.message });
  }
  if (action === "register_email" && isReservedSharedDemoEmail(email)) {
    return res.status(409).json({ message: "This email address is reserved for approved demo staff accounts." });
  }

  if (!action || !code) {
    return res.status(400).json({ message: "Action and code required." });
  }

  try {
    const verification = await verifyEmailCode({
      email,
      action,
      code,
    });

    if (!verification.ok) {
      return res.status(400).json({
        message: verification.reason === "locked"
          ? "Too many incorrect codes. Request a new verification code."
          : "Invalid or expired code.",
      });
    }

    // Keep registration verification progress resumable for both web and mobile.
    if (action.startsWith("register_")) {
      const existing = req.session.registrationProgress || {};
      const data = existing.formData || {};
      if (action === "register_email") {
        data.email = normalizeEmail(email);
        data.emailVerified = true;
      }
      data.verificationChannel = "email";
      data.phoneVerified = false;
      req.session.registrationProgress = {
        ...existing,
        email: normalizeEmail(email || existing.email || data.email),
        stepIndex: Math.max(1, Number(existing.stepIndex) || 0),
        formData: data,
      };
    }

    const registrationVerificationToken = action.startsWith("register_")
      ? signRegistrationVerificationToken({
        email: action === "register_email" ? email : "",
      })
      : "";

    return req.session.save((error) => {
      if (error) return res.status(500).json({ message: "Unable to save verification progress." });
      return res.json({
        message: "Verification successful.",
        registrationProgress: req.session.registrationProgress || null,
        registrationVerificationToken: registrationVerificationToken || undefined,
      });
    });
  } catch (err) {
    console.error("[EMAIL VERIFICATION] Verification failed:", err);
    return res.status(500).json({ message: "Unable to verify the email code." });
  }
};

const checkAliasAvailability = async (req, res) => {
  const submittedAlias = String(req.query.alias || "");
  if (!/^[a-z0-9._-]{6,30}$/i.test(submittedAlias)) {
    return res.status(400).json({ message: "Username must be 6–30 characters and may contain letters, numbers, dots, underscores, or hyphens only." });
  }
  const alias = submittedAlias.toLowerCase();

  try {
    const existing = await User.findOne({
      $or: [{ alias }, { username: alias }],
    });
    return res.json({ available: !existing });
  } catch (err) {
    return res.status(500).json({ message: "Error checking alias." });
  }
};

const { validateRegistrationConsent, registrationConsentRecord } = require("../domain/registrationConsent");
const { acquisitionFromTracking } = require("../domain/acquisitionAttribution");
const register = async (req, res) => {
  const {
    name_first,
    name_last,
    suffix,
    alias,
    email,
    phone,
    password,
    address,
    municipality,
    municipality_code,
    submunicipality,
    submunicipality_code,
    thoroughfare,
    property_block_lot,
    apartment_unit,
    landmark,
    plus_code,
    contact_method,
    messenger_handle,
    delivery_instructions,
    locations = [],
    registrationVerificationToken,
  } = req.body;
  try {
    const submittedAlias = String(alias ?? "");
    if (submittedAlias !== "" && (submittedAlias.length < 6 || submittedAlias.length > 30 || !/^[a-z0-9._-]+$/i.test(submittedAlias))) {
      const message = "Username must be 6–30 characters and may contain letters, numbers, dots, underscores, or hyphens only.";
      return res.status(400).json({ message, fields: { alias: message } });
    }
    const firstName = validatePersonName(name_first, "First name");
    const lastName = validatePersonName(name_last, "Last name");
    const checkedSuffix = validateAccountSuffix(suffix);
    if (firstName.error || lastName.error) {
      return res.status(400).json({ message: firstName.error || lastName.error, fields: { ...(firstName.error ? { name_first: firstName.error } : {}), ...(lastName.error ? { name_last: lastName.error } : {}) } });
    }
    if (checkedSuffix.error) return res.status(400).json({ message: checkedSuffix.error, fields: { suffix: checkedSuffix.error } });
    const passwordError = validateAccountPassword(password, getPasswordIdentity({ alias, email, name_first, name_last }));
    if (passwordError) return res.status(400).json({ message: passwordError, fields: { password: passwordError } });
    const normalizedEmail = normalizeEmail(email);
    if (!isValidEmail(normalizedEmail)) {
      return res.status(400).json({ message: "A valid email address is required." });
    }
    const emailValidation = await validateEmailAddress(normalizedEmail);
    if (!emailValidation.ok) {
      return res.status(400).json({ message: emailValidation.message });
    }
    if (isReservedSharedDemoEmail(normalizedEmail)) {
      return res.status(409).json({ message: "This email address is reserved for approved demo staff accounts." });
    }
    const normalizedPhone = canonicalizePhMobile(phone);
    if (normalizedPhone && !isValidPhMobile(normalizedPhone)) {
      return res.status(400).json({ message: "Enter a Philippine mobile number such as 09123456789 or +639123456789, or leave the optional phone field empty." });
    }
    const registrationProgress = req.session?.registrationProgress?.formData || {};
    const emailVerified = Boolean(
      registrationProgress.emailVerified
      && normalizeEmail(registrationProgress.email) === normalizedEmail,
    );

    let tokenVerified = false;
    if (registrationVerificationToken) {
      try {
        const decoded = jwt.verify(registrationVerificationToken, env.jwtSecret);
        tokenVerified = decoded?.purpose === "registration_verification"
          && Boolean(decoded.email && normalizeEmail(decoded.email) === normalizedEmail);
      } catch (_error) {
        tokenVerified = false;
      }
    }

    if (!emailVerified && !tokenVerified) {
      return res.status(403).json({
        message: "Verify your email before creating an account.",
      });
    }

    const consentError = validateRegistrationConsent(req.body.legalConsent);
    if (consentError) return res.status(400).json({ message: consentError });
    if (!Array.isArray(locations) || locations.some((location) => !location?.address || typeof location.address !== "object" || Array.isArray(location.address))) {
      return res.status(400).json({ message: "Choose or enter a valid delivery address." });
    }
    for (const { address: locationAddress } of locations) {
      // Earlier signup clients omitted the delivery phone and could leave the ZIP code blank.
      const includesDeliveryPhone = Object.hasOwn(locationAddress, "phone");
      if (String(locationAddress.street ?? "").trim()) {
        const streetError = validateHumanText(locationAddress.street, { max: 180, label: "Street address", kind: "address" });
        if (streetError) return res.status(400).json({ message: streetError, fields: { street: streetError } });
      }
      if (includesDeliveryPhone) {
        if (!isValidPhMobile(locationAddress.phone)) {
          const message = "Enter a Philippine delivery mobile number such as 09123456789 or +639123456789.";
          return res.status(400).json({ message, fields: { phone: message } });
        }
        if (["region", "province", "city", "barangay", "street"].some((field) => !String(locationAddress[field] ?? "").trim())) {
          return res.status(400).json({ message: "Complete the region, province, city, barangay, and street address." });
        }
      }
      if (includesDeliveryPhone || String(locationAddress.postalCode ?? "").trim()) {
        const message = validatePostalCodeForAddress(locationAddress);
        if (message) return res.status(400).json({ message, fields: { postalCode: message } });
      }
    }

    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(password, salt);

    const aliasDisplay = String(alias || "").trim() || normalizedEmail.split("@")[0];
    const finalAlias = normalizeIdentifier(aliasDisplay);

    const primaryLoc = locations[0] || null;
    let assignedBranch = "";
    if (primaryLoc?.address) {
      try {
        assignedBranch = (await resolveConfiguredBranch(primaryLoc.address))?.name || "";
      } catch (error) {
        // Coverage can be retried later from the saved address. A temporary
        // branch lookup issue must not prevent a verified customer signup.
        console.error("Unable to assign registration branch:", error.message);
      }
    }
    const addressString = primaryLoc
      ? `${primaryLoc.address.street}, ${primaryLoc.address.city}, ${primaryLoc.address.province}`.trim()
      : "";

    const newUser = await User.create({
      legalConsent: registrationConsentRecord(req.body.legalConsent),
      name: `${firstName.value} ${lastName.value}`,
      name_first: firstName.value,
      name_last: lastName.value,
      suffix: checkedSuffix.value,
      alias: finalAlias,
      aliasDisplay,
      ...(normalizedEmail ? { email: normalizedEmail } : {}),
      ...(normalizedPhone ? { phone: normalizedPhone } : {}),
      passwordHash,
      messenger_handle,
      // Public registration must never be allowed to provision a privileged
      // account or choose its own branch. Staff are created by Super Admin.
      role: "customer",
      sourceOfAcquisition: acquisitionFromTracking(req.body.registrationAttribution),
      assignedBranch,
      activeBranch: assignedBranch,
      address: addressString,
      municipality: municipality || primaryLoc?.address?.city || "",
      municipality_code: municipality_code || "",
      submunicipality: submunicipality || primaryLoc?.address?.barangay || "",
      submunicipality_code: submunicipality_code || "",
      thoroughfare: thoroughfare || "",
      property_block_lot: property_block_lot || "",
      apartment_unit: apartment_unit || "",
      landmark: landmark || "",
      plus_code: plus_code || "",
      contact_method: "email",
      billingAddress: primaryLoc ? primaryLoc.address : {},
      location: primaryLoc || { address: {}, coordinates: {} },
      delivery_instructions: delivery_instructions || "",
      addresses: locations.map((loc, idx) => ({
        ...loc.address,
        label: `Location ${idx + 1}`,
        type: "home",
        name: `${firstName.value} ${lastName.value}`,
        phone: resolveDeliveryPhone(loc.address.phone, normalizedPhone),
        isDefault: idx === 0,
      })),
      accountStatus: "active",
    });

    // Final database purge for this email after successful registration
    await OtpRequest.deleteMany({
      email: normalizedEmail,
      action: "register_email",
    });
    if (req.session) req.session.destroy();

    const token = signUserAccessToken(newUser);
    markAuthActivity(req, newUser, "user_registered", "Customer account created", newUser.createdAt);
    return res.json({ success: true, token, user: newUser.toJSON() });
  } catch (err) {
    const conflictMessage = duplicateIdentityMessage(err);
    if (conflictMessage) {
      return res.status(409).json({ message: conflictMessage });
    }
    console.error("Registration failed:", err.message);
    return res.status(500).json({
      message: "Unable to create your account right now. Please try again.",
    });
  }
};

const loginEmailErrorMessage = (error, fallback) => {
  if (Number(error?.status) === 429) return error.message;
  if (error?.code === "VERIFICATION_EMAIL_UNCONFIGURED" && env.nodeEnv === "development" && !process.env.VERCEL) {
    return "Sign-in email is not configured on the local server. Set up Resend or SMTP and restart the backend.";
  }
  return fallback;
};

const login = async (req, res) => {
  const { identifier, password } = req.body;
  try {
    const account = await findAccountByIdentifier(identifier);
    if (account.ambiguous) {
      return res.status(409).json({
        message: "This demo email belongs to multiple accounts. Sign in with the account's unique login ID.",
      });
    }
    const user = account.user;

    if (user?.lockoutUntil && user.lockoutUntil > new Date()) {
      return respondWithLoginLockout(res, user.lockoutUntil);
    }
    if (
      user &&
      (user.isDeleted || ["disabled", "deleted"].includes(String(user.accountStatus || "")))
    ) {
      return res.status(403).json({ message: "This account is not active." });
    }
    const passwordMatches = Boolean(
      user?.passwordHash
      && await bcrypt.compare(String(password || ""), user.passwordHash),
    );
    if (!passwordMatches) {
      if (user && await recordFailedLogin(user)) {
        return respondWithLoginLockout(res, user.lockoutUntil);
      }
      return res.status(401).json({ message: "Invalid credentials" });
    }
    const email = normalizeEmail(user.email);
    if (!isValidEmail(email)) {
      return res.status(409).json({ message: "This account does not have a valid verification email. Contact your administrator." });
    }
    const challengeId = crypto.randomUUID();
    const { otpRequest } = await createEmailVerification({
      accountId: user.id,
      challengeId,
      email,
      action: "login_verification",
      metadata: { role: user.role },
    });
    const challengeToken = jwt.sign(
      {
        purpose: "login_email_verification",
        sub: user.id,
        jti: challengeId,
        securityVersion: Number(user.security?.sessionVersion || 0),
      },
      env.jwtSecret,
      { expiresIn: `${OTP_TTL_MINUTES}m` },
    );
    return res.json({
      success: true,
      requiresEmailVerification: true,
      challengeToken,
      maskedEmail: email.replace(/^(.{1,2}).*(@.*)$/, "$1***$2"),
      expiresAt: otpRequest.expiresAt,
      resendAvailableAt: new Date(otpRequest.requestedAt.getTime() + OTP_RESEND_COOLDOWN_SECONDS * 1000),
      message: "Enter the verification code sent to your account email.",
    });
  } catch (err) {
    const status = Number(err?.status) || 500;
    return res.status(status).json({
      message: loginEmailErrorMessage(err, "Unable to send the sign-in verification code. Please try again."),
      retryAfterSeconds: err?.retryAfterSeconds || undefined,
    });
  }
};

const readLoginEmailChallenge = (challengeToken) => {
  const payload = jwt.verify(String(challengeToken || ""), env.jwtSecret);
  if (payload?.purpose !== "login_email_verification" || !payload?.sub || !payload?.jti) throw new Error("invalid challenge");
  return payload;
};

const verifyLoginEmail = async (req, res) => {
  try {
    let payload;
    try {
      payload = readLoginEmailChallenge(req.body?.challengeToken);
    } catch (_error) {
      return res.status(401).json({ message: "The sign-in verification has expired. Sign in again." });
    }
    const user = await User.findById(payload.sub);
    if (!user) return res.status(401).json({ message: "Invalid sign-in verification." });
    if (user.isDeleted || ["disabled", "deleted"].includes(String(user.accountStatus || ""))) {
      return res.status(403).json({ message: "This account is not active." });
    }
    if (
      payload.securityVersion !== undefined
      && Number(payload.securityVersion) !== Number(user.security?.sessionVersion || 0)
    ) {
      return res.status(401).json({ message: "The sign-in verification has expired. Sign in again." });
    }
    if (user.lockoutUntil && user.lockoutUntil > new Date()) {
      return respondWithLoginLockout(res, user.lockoutUntil);
    }
    const verification = await verifyEmailCode({
      accountId: user.id,
      challengeId: payload.jti,
      email: user.email,
      action: "login_verification",
      code: req.body?.code,
    });
    if (!verification.ok) {
      if (await recordFailedLogin(user)) {
        return respondWithLoginLockout(res, user.lockoutUntil);
      }
      return res.status(401).json({
        message: verification.reason === "locked"
          ? "Too many incorrect codes. Sign in again to request a new code."
          : "The verification code is incorrect or expired.",
      });
    }
    user.failedLoginAttempts = 0;
    user.lockoutUntil = null;
    user.lastLogin = new Date();
    await user.save();
    const token = signUserAccessToken(user);
    markAuthActivity(req, user, "user_login", "Sign-in verified", user.lastLogin);
    return res.json({ success: true, token, user: user.toJSON() });
  } catch (error) {
    console.error("Email login verification failed:", error.message);
    return res.status(500).json({ message: "Unable to verify the sign-in code." });
  }
};

const resendLoginEmail = async (req, res) => {
  try {
    let payload;
    try {
      payload = readLoginEmailChallenge(req.body?.challengeToken);
    } catch (_error) {
      return res.status(401).json({ message: "The sign-in verification has expired. Sign in again." });
    }
    const user = await User.findById(payload.sub);
    if (!user || Number(payload.securityVersion || 0) !== Number(user.security?.sessionVersion || 0)) {
      return res.status(401).json({ message: "The sign-in verification has expired. Sign in again." });
    }
    if (user.isDeleted || ["disabled", "deleted"].includes(String(user.accountStatus || ""))) {
      return res.status(403).json({ message: "This account is not active." });
    }
    if (user.lockoutUntil && user.lockoutUntil > new Date()) {
      return respondWithLoginLockout(res, user.lockoutUntil);
    }
    const { otpRequest } = await createEmailVerification({
      accountId: user.id,
      challengeId: payload.jti,
      email: user.email,
      action: "login_verification",
      metadata: { role: user.role, resend: true },
    });
    const challengeToken = jwt.sign(
      {
        purpose: "login_email_verification",
        sub: user.id,
        jti: payload.jti,
        securityVersion: Number(user.security?.sessionVersion || 0),
      },
      env.jwtSecret,
      { expiresIn: `${OTP_TTL_MINUTES}m` },
    );
    return res.json({
      message: "A new sign-in code was sent.",
      challengeToken,
      expiresAt: otpRequest.expiresAt,
      resendAvailableAt: new Date(otpRequest.requestedAt.getTime() + OTP_RESEND_COOLDOWN_SECONDS * 1000),
    });
  } catch (error) {
    return res.status(error.status || 502).json({
      message: loginEmailErrorMessage(error, "Unable to send a new sign-in code."),
      retryAfterSeconds: error.retryAfterSeconds || undefined,
    });
  }
};

const logout = async (req, res) => {
  console.info("[AUTH] Clearing the current registration session.");
  try {
    const actor = await logoutActor(req);
    if (actor) markAuthActivity(req, actor, "user_logout", "User signed out");
    const email =
      req.session?.registrationProgress?.email ||
      req.session?.tempRegistrationEmail;
    if (email) {
      const deleted = await OtpRequest.deleteMany({
        email: normalizeEmail(email),
        action: "register_email",
      });
      console.info(`[AUTH] Cleared ${deleted.deletedCount} temporary email verification request(s).`);
    }
    if (req.session) {
      req.session.destroy(() => {
        res.clearCookie("aeropulse.sid");
        return res.json({ success: true });
      });
    } else {
      res.json({ success: true });
    }
  } catch (err) {
    res.status(500).json({ message: "Reset failed." });
  }
};

const getSession = async (req, res) => {
  return res.json({
    session: {
      registrationProgress: req.session?.registrationProgress || null,
      cart: req.session?.cart || [],
    },
  });
};

const updateRegistrationProgress = async (req, res) => {
  const incoming = req.body?.progress;
  if (!incoming || typeof incoming !== "object") {
    return res.status(400).json({ message: "Registration progress is required." });
  }

  req.session.registrationProgress = mergeClientRegistrationProgress({
    existing: req.session.registrationProgress || {},
    incoming,
  });
  return req.session.save((error) => {
    if (error) return res.status(500).json({ message: "Unable to save registration progress." });
    return res.json({ success: true, registrationProgress: req.session.registrationProgress });
  });
};

const updateCart = async (req, res) => {
  req.session.cart = req.body.cart;
  return req.session.save((error) => {
    if (error) return res.status(500).json({ message: "Unable to save your cart." });
    return res.json({ success: true });
  });
};

const me = async (req, res) => {
  const user =
    req.authUser ||
    (req.user?.sub ? await User.findById(req.user.sub) : null);
  if (!user) return res.status(404).json({ message: "User not found" });
  const profile = user.toJSON ? user.toJSON() : user;
  if (profile.role === "customer" && Array.isArray(profile.addresses)) {
    return res.json({ user: { ...profile, addresses: withDeliveryPhones(profile.addresses, profile.phone) } });
  }
  return res.json({ user: profile });
};

const requestPasswordReset = async (req, res) => {
  if (req.body.channel && req.body.channel !== "email") {
    return res.status(400).json({ message: "Use email verification." });
  }
  const channel = "email";
  const identifier = normalizeIdentifier(req.body.identifier || req.body.email || "");
  const identifierError = recoveryIdentifierError(identifier);
  if (identifierError) return res.status(400).json({ message: identifierError });
  const accountLoginId = normalizeIdentifier(req.body.accountLoginId || "");
  const account = await resolvePasswordRecoveryAccount({ identifier, accountLoginId });
  if (account.requiresAccountLoginId || account.ambiguous) {
    return res.status(409).json({ message: "This demo email belongs to multiple accounts. Enter the account's unique login ID to choose the account to recover." });
  }
  if (account.invalidAccountLoginId) {
    return res.status(400).json({ message: "The shared demo email and account login ID do not match an approved demo account." });
  }
  const user = account.user;
  if (!user) return res.json({ message: "If the account exists, a verification code has been sent." });
  const email = normalizeEmail(user.email);
  if (!isValidEmail(email)) return res.status(409).json({ message: "This account does not have a valid recovery email. Contact your administrator." });

  try {
    const { otpRequest } = await createEmailVerification({
      accountId: user.id,
      email,
      action: "password_reset",
      channel,
    });
    return res.json({
      message: "If the account exists, a verification code has been sent.",
      expiresAt: otpRequest.expiresAt,
      resendAvailableAt: new Date(otpRequest.requestedAt.getTime() + OTP_RESEND_COOLDOWN_SECONDS * 1000),
    });
  } catch (error) {
    return res.status(error.status || 502).json({
      message: error.message || "Unable to send verification code.",
      retryAfterSeconds: error.retryAfterSeconds || undefined,
    });
  }
};

const resetPasswordWithCode = async (req, res) => {
  const { email: requestedEmail, identifier, code, newPassword } = req.body;
  if (req.body.channel && req.body.channel !== "email") {
    return res.status(400).json({ message: "Use email verification." });
  }
  const channel = "email";
  const passwordError = validateAccountPassword(newPassword, [identifier, requestedEmail, req.body.accountLoginId]);
  if (passwordError) return res.status(400).json({ message: passwordError, fields: { newPassword: passwordError } });
  const accountIdentifier = normalizeIdentifier(identifier || requestedEmail);
  const identifierError = recoveryIdentifierError(accountIdentifier);
  if (identifierError) return res.status(400).json({ message: identifierError });
  const accountLoginId = normalizeIdentifier(req.body.accountLoginId || "");
  const account = await resolvePasswordRecoveryAccount({ identifier: accountIdentifier, accountLoginId });
  if (account.requiresAccountLoginId || account.ambiguous) {
    return res.status(409).json({ message: "This demo email belongs to multiple accounts. Enter the account's unique login ID to choose the account to recover." });
  }
  if (account.invalidAccountLoginId) {
    return res.status(400).json({ message: "The shared demo email and account login ID do not match an approved demo account." });
  }
  const user = account.user;
  if (!user) {
    return res.status(400).json({ message: "The verification code is incorrect or expired." });
  }
  const normalizedEmail = normalizeEmail(user.email);
  if (!isValidEmail(normalizedEmail)) return res.status(409).json({ message: "This account does not have a valid recovery email. Contact your administrator." });
  const verification = await verifyEmailCode({
    accountId: user.id,
    email: normalizedEmail,
    action: "password_reset",
    channel,
    code,
    validateBeforeConsume: async () => {
      const error = validateAccountPassword(newPassword, getPasswordIdentity(user));
      if (error) return error;
      if (await bcrypt.compare(newPassword, user.passwordHash || "")) {
        return "New password must be different from your current password.";
      }
      return "";
    },
  });
  if (verification.reason === "precondition") {
    return res.status(400).json({ message: verification.message, fields: { newPassword: verification.message } });
  }
  if (!verification.ok) {
    return res.status(400).json({
      message: verification.reason === "locked"
        ? "Too many incorrect codes. Request a new verification code."
        : "The verification code is incorrect or expired.",
    });
  }
  const salt = await bcrypt.genSalt(10);
  user.passwordHash = await bcrypt.hash(newPassword, salt);
  user.security.sessionVersion = Number(user.security?.sessionVersion || 0) + 1;
  await user.save();
  markAuthActivity(req, user, "user_password_reset", "Password reset verified");
  res.json({ message: "Success" });
};

module.exports = {
  register,
  login,
  verifyLoginEmail,
  resendLoginEmail,
  logout,
  me,
  requestPasswordReset,
  requestOtp,
  verifyOtp,
  checkAliasAvailability,
  resetPasswordWithCode,
  getSession,
  updateRegistrationProgress,
  updateCart,
};
