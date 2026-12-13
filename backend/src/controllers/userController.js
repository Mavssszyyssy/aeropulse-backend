const bcrypt = require("bcryptjs");
const mongoose = require("mongoose");
const User = require("../models/User");
const AuditLog = require("../models/AuditLog");
const { getPasswordIdentity, validateAccountPassword } = require("../domain/passwordStrength");
const { validatePersonName } = require("../domain/personNameValidation");
const { validateAccountSuffix } = require("../domain/accountSuffix");
const { BRANCHES } = require("../domain/branchRouting");
const Order = require("../models/Order");
const Notification = require("../models/Notification");
const Unit = require("../models/Unit");
const Task = require("../models/Task");
const ServiceRequest = require("../models/ServiceRequest");
const ContactMessage = require("../models/ContactMessage");
const { notifyOperationalStaff } = require("../services/operationalNotificationService");
const { resolveConfiguredBranch } = require("../services/branchCoverageService");
const env = require("../config/env");
const { validatePostalCodeForAddress } = require("../utils/postalCodeValidation");
const { validateHumanText } = require("../domain/textFieldValidation");
const {
  SHARED_DEMO_EMAIL,
  MAX_SHARED_DEMO_ACCOUNTS,
  canUseSharedDemoEmail,
  isProtectedDemoStaff,
} = require("../domain/demoStaffPolicy");
const { normalizeServiceQuota } = require("../domain/technicianServiceQuota");
const { containsProtectedAdminFields } = require("../domain/adminSettingsPolicy");
const { invalidateAuthCache } = require("../middleware/auth");
const { validateEmailAddress } = require("../services/emailDomainPolicyService");
const { signUserAccessToken } = require("../utils/token");

const PROFILE_VISIBILITY_VALUES = ["public", "private", "role_based"];
const NOTIFICATION_TYPES = ["account", "order", "system"];
const MAX_SAVED_ADDRESSES = 8;

const { canonicalizePhMobile, isValidPhMobile, resolveDeliveryPhone, withDeliveryPhones } = require("../utils/phMobile");
const { withIdentityConflict } = require("../utils/optionalIdentity");
const sanitizeText = (value = "", maxLength = 120) =>
  String(value || "")
    .trim()
    .slice(0, maxLength);
const sanitizeOptionalUsername = (value = "") =>
  String(value || "")
    .trim()
    .toLowerCase();
const isValidUsername = (value = "") =>
  !value || /^[a-z0-9_.-]{3,30}$/.test(value);
const normalizeEmail = (value = "") => String(value || "").trim().toLowerCase();
const isValidEmail = (value = "") => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizeEmail(value));
const isAllowedAvatarUrl = (value = "") => {
  const avatar = String(value || "").trim();
  if (!avatar) return true;
  if (avatar.length > 2_000_000) return false;
  if (/^https?:\/\//i.test(avatar)) return true;
  if (/^data:image\/(png|jpe?g|webp|gif);base64,[a-z0-9+/=\s]+$/i.test(avatar))
    return true;
  return false;
};
const sanitizeAddressPayload = (payload = {}) => {
  const label = sanitizeText(payload.label, 80);
  const type = ["home", "office", "other"].includes(payload.type)
    ? payload.type
    : "other";
  const name = sanitizeText(payload.name, 120);
  const region = sanitizeText(payload.region, 120);
  const regionCode = sanitizeText(payload.regionCode, 40);
  const province = sanitizeText(payload.province, 120);
  const provinceCode = sanitizeText(payload.provinceCode, 40);
  const street = sanitizeText(payload.street, 180);
  const barangay = sanitizeText(payload.barangay, 120);
  const submunicipalityCode = sanitizeText(payload.submunicipalityCode, 40);
  const city = sanitizeText(payload.city, 120);
  const municipalityCode = sanitizeText(payload.municipalityCode, 40);
  const postalCode = sanitizeText(payload.postalCode, 20);
  const phone = canonicalizePhMobile(payload.phone || "");

  return {
    label,
    type,
    name,
    region,
    regionCode,
    province,
    provinceCode,
    street,
    barangay,
    submunicipalityCode,
    city,
    municipalityCode,
    postalCode,
    phone,
    isDefault: Boolean(payload.isDefault),
  };
};
const validateAddress = (address = {}) => {
  const errors = {};
  const nameResult = validatePersonName(address.name, "Recipient name", { maxLength: 60 });
  if (nameResult.error) errors.name = nameResult.error;
  if (!address.region || !String(address.region).trim()) {
    errors.region = "Region is required";
  }
  if (!address.province || !String(address.province).trim()) {
    errors.province = "Province is required";
  }
  if (!address.barangay || !String(address.barangay).trim()) {
    errors.barangay = "Barangay is required";
  }
  if (!address.street || !String(address.street).trim()) {
    errors.street = "Street address is required";
  } else {
    const streetError = validateHumanText(address.street, { max: 180, label: "Street address", kind: "address" });
    if (streetError) errors.street = streetError;
  }
  if (!address.city || !String(address.city).trim()) {
    errors.city = "City is required";
  }
  if (!address.phone || !String(address.phone).trim()) {
    errors.phone = "Phone number is required";
  } else if (!/^09\d{9}$/.test(address.phone)) {
    errors.phone = "Enter a Philippine mobile number such as 09123456789 or +639123456789.";
  }
  const postalCodeError = validatePostalCodeForAddress(address);
  if (postalCodeError) errors.postalCode = postalCodeError;
  return Object.keys(errors).length > 0 ? errors : null;
};
const normalizeDefaultAddress = (addresses = [], preferredDefaultIndex = -1) => {
  if (addresses.length === 0) return;
  const requestedDefaultIndex =
    Number.isInteger(preferredDefaultIndex) &&
    preferredDefaultIndex >= 0 &&
    preferredDefaultIndex < addresses.length
      ? preferredDefaultIndex
      : addresses.findIndex((item) => item.isDefault);
  const defaultIndex = requestedDefaultIndex >= 0 ? requestedDefaultIndex : 0;
  addresses.forEach((item, index) => {
    item.isDefault = index === defaultIndex;
  });
};
const formatAddressLine = (address = {}) =>
  [
    address.street,
    address.barangay,
    address.city,
    address.province,
    address.region,
  ]
    .map((part) => sanitizeText(part, 180))
    .filter(Boolean)
    .join(", ");
const syncPrimaryAddressFromDefault = (user, addresses = []) => {
  const defaultAddress =
    addresses.find((item) => item.isDefault) || addresses[0] || null;
  if (!defaultAddress) {
    user.billingAddress = {
      region: "",
      province: "",
      city: "",
      barangay: "",
      street: "",
    };
    user.address = "";
    return;
  }

  user.billingAddress = {
    region: sanitizeText(defaultAddress.region, 120),
    regionCode: sanitizeText(defaultAddress.regionCode, 40),
    province: sanitizeText(defaultAddress.province, 120),
    provinceCode: sanitizeText(defaultAddress.provinceCode, 40),
    city: sanitizeText(defaultAddress.city, 120),
    municipalityCode: sanitizeText(defaultAddress.municipalityCode, 40),
    barangay: sanitizeText(defaultAddress.barangay, 120),
    submunicipalityCode: sanitizeText(defaultAddress.submunicipalityCode, 40),
    street: sanitizeText(defaultAddress.street, 180),
  };
  user.address = formatAddressLine(defaultAddress);
};

// The default saved address is the source of truth for a customer's service
// branch. Clear a previous branch when the new address has no coverage match.
const syncCustomerBranchFromDefault = async (user, addresses = []) => {
  if (user.role !== "customer") return;
  const address = addresses.find((item) => item.isDefault) || addresses[0] || null;
  const branch = address ? await resolveConfiguredBranch(address) : null;
  const branchName = branch?.name || "";
  user.assignedBranch = branchName;
  user.activeBranch = branchName;
};

const hasLegacyAddressData = (user) => Boolean(
  user?.address ||
  user?.thoroughfare ||
  user?.municipality ||
  user?.submunicipality ||
  user?.billingAddress?.street ||
  user?.billingAddress?.city,
);

// Profile settings use legacy fields while checkout uses the saved-address
// list. Keep the default saved address current whenever the profile changes.
const syncDefaultAddressFromProfile = (user) => {
  const addresses = Array.isArray(user.addresses)
    ? user.addresses.map((item) => item?.toObject?.() || item)
    : [];
  const defaultIndex = addresses.findIndex((item) => item?.isDefault);
  const index = defaultIndex >= 0 ? defaultIndex : 0;
  const existing = addresses[index] || {};
  const billing = user.billingAddress?.toObject?.() || user.billingAddress || {};
  const street = [user.apartment_unit, user.property_block_lot, user.thoroughfare]
    .map((value) => sanitizeText(value, 180))
    .filter(Boolean)
    .join(", ");

  const nextAddress = {
    ...existing,
    label: existing.label || "Primary Address",
    type: existing.type || "home",
    name:
      sanitizeText(user.name, 120) ||
      [user.name_first, user.name_last]
        .map((value) => sanitizeText(value, 80))
        .filter(Boolean)
        .join(" ") ||
      existing.name ||
      "Customer",
    phone: resolveDeliveryPhone(existing.phone, addresses.length ? "" : user.phone),
    region: sanitizeText(billing.region, 120) || existing.region || "",
    province: sanitizeText(billing.province, 120) || existing.province || "",
    city: sanitizeText(user.municipality, 120) || sanitizeText(billing.city, 120) || existing.city || "",
    barangay:
      sanitizeText(user.submunicipality, 120) ||
      sanitizeText(billing.barangay, 120) ||
      existing.barangay ||
      "",
    street: street || sanitizeText(billing.street, 180) || existing.street || sanitizeText(user.address, 180),
    postalCode: existing.postalCode || user.location?.address?.postalCode || "",
    isDefault: true,
  };

  // A customer may intentionally skip delivery address collection at sign-up.
  // Profile-only updates (such as changing a name or mobile number) must not
  // manufacture an incomplete address record for that account.
  const hasAddressDetails = [
    nextAddress.region,
    nextAddress.province,
    nextAddress.city,
    nextAddress.barangay,
    nextAddress.street,
  ].some((value) => Boolean(sanitizeText(value, 180)));
  if (addresses.length === 0 && !hasAddressDetails) return;

  if (addresses.length === 0) addresses.push(nextAddress);
  else addresses[index] = nextAddress;
  normalizeDefaultAddress(addresses);
  user.addresses = addresses;
  syncPrimaryAddressFromDefault(user, addresses);
};

const normalizePreferences = (current, payload = {}) => {
  const next = { ...current };
  if (payload.language !== undefined)
    next.language = sanitizeText(payload.language, 40) || "English";
  if (payload.currency !== undefined)
    next.currency = sanitizeText(payload.currency, 10) || "PHP";
  if (payload.timezone !== undefined)
    next.timezone = sanitizeText(payload.timezone, 80) || "Asia/Manila";
  if (payload.autoBook !== undefined) next.autoBook = Boolean(payload.autoBook);
  if (payload.darkMode !== undefined) {
    next.darkMode = Boolean(payload.darkMode);
    next.theme = next.darkMode ? "dark" : "light";
  }
  if (payload.theme !== undefined) {
    const normalizedTheme = String(payload.theme || "").toLowerCase();
    if (["light", "dark"].includes(normalizedTheme)) {
      next.theme = normalizedTheme;
      next.darkMode = normalizedTheme === "dark";
    }
  }
  return next;
};

const normalizePrivacy = (current, payload = {}) => {
  const next = { ...current };
  if (payload.profileVisibility !== undefined) {
    const visibility = String(payload.profileVisibility || "").toLowerCase();
    next.profileVisibility = PROFILE_VISIBILITY_VALUES.includes(visibility)
      ? visibility
      : current.profileVisibility;
  }
  if (payload.dataSharing !== undefined)
    next.dataSharing = Boolean(payload.dataSharing);
  if (payload.showEmail !== undefined)
    next.showEmail = Boolean(payload.showEmail);
  if (payload.showPhone !== undefined)
    next.showPhone = Boolean(payload.showPhone);
  if (payload.activityStatus !== undefined)
    next.activityStatus = Boolean(payload.activityStatus);
  return next;
};

const normalizeNotifications = (current, payload = {}) => {
  const next = { ...current, sms: false };
  const booleanKeys = [
    "email",
    "inApp",
    "push",
    "accountUpdates",
    "orderUpdates",
    "systemAlerts",
    "promotions",
    "serviceUpdates",
  ];
  booleanKeys.forEach((key) => {
    if (payload[key] !== undefined) {
      next[key] = Boolean(payload[key]);
    }
  });

  // Older records may contain only one of these keys. Seed a missing key once,
  // but preserve independent user choices after both preferences exist.
  if (next.inApp === undefined) next.inApp = Boolean(next.push);
  if (next.push === undefined) next.push = Boolean(next.inApp);
  return next;
};

const canManageTargetProfile = (manager, target) => {
  if (!manager || !target) return false;
  if (String(manager._id) === String(target._id)) return true;
  if (manager.role === "superadmin") return true;
  if (manager.role === "admin") {
    if (!["customer", "technician"].includes(target.role)) return false;
    const managerBranch = String(manager.activeBranch || manager.assignedBranch || "").trim();
    const targetBranch = String(target.activeBranch || target.assignedBranch || "").trim();
    return Boolean(managerBranch && targetBranch && managerBranch === targetBranch);
  }
  return false;
};

const applyProfileUpdate = async (
  user,
  payload = {},
  { allowEmailChange = false } = {},
) => {
  // Validate the editable customer identity before mutating the document.
  // A rejected field must not leave another field changed in the live session.
  const firstNameCheck = payload.name_first === undefined ? null : validatePersonName(payload.name_first, "First name");
  const lastNameCheck = payload.name_last === undefined ? null : validatePersonName(payload.name_last, "Last name");
  const suffixCheck = payload.suffix === undefined ? null : validateAccountSuffix(payload.suffix);
  if (firstNameCheck?.error || lastNameCheck?.error) {
    return { ok: false, status: 400, message: firstNameCheck?.error || lastNameCheck.error };
  }
  if (suffixCheck?.error) return { ok: false, status: 400, message: suffixCheck.error };
  const aliasDisplay = payload.alias === undefined ? null : String(payload.alias || "").trim();
  const proposedAlias = aliasDisplay?.toLowerCase() ?? null;
  if (proposedAlias !== null) {
    if (user.role === "customer" && !/^[a-z0-9_.-]{3,30}$/.test(proposedAlias)) {
      return { ok: false, status: 400, message: "Username must be 3-30 letters, numbers, dots, underscores, or hyphens." };
    }
    if (user.role === "technician" && proposedAlias !== String(user.alias || "").trim().toLowerCase() &&
      !/^[a-z0-9_.-]{3,30}$/.test(proposedAlias)) {
      return { ok: false, status: 400, message: "Sign-in alias must be 3-30 letters, numbers, dots, underscores, or hyphens." };
    }
    if (proposedAlias) {
      const existing = await User.findOne({ $or: [{ alias: proposedAlias }, { username: proposedAlias }], _id: { $ne: user._id } }).select("_id");
      if (existing) return { ok: false, status: 409, message: "Alias is already taken." };
    }
  }
  const proposedPhone = payload.phone === undefined ? null : canonicalizePhMobile(payload.phone);
  if (proposedPhone !== null) {
    if (!isValidPhMobile(payload.phone)) {
      return { ok: false, status: 400, message: "Enter a Philippine mobile number such as 09123456789 or +639123456789. Spaces and dashes are allowed." };
    }
    const existing = await User.findOne({ phone: proposedPhone, _id: { $ne: user._id } }).select("_id");
    if (existing) return { ok: false, status: 409, message: "Phone number is already in use." };
  }
  if (payload.name !== undefined && payload.name_first === undefined && payload.name_last === undefined) {
    const parts = String(payload.name || "").trim().split(/\s+/);
    const first = validatePersonName(parts[0], "First name");
    const last = validatePersonName(parts.slice(1).join(" "), "Last name");
    if (first.error || last.error) return { ok: false, status: 400, message: first.error || last.error };
    user.name_first = first.value;
    user.name_last = last.value;
    user.name = `${first.value} ${last.value}`;
  }
  if (payload.name_first !== undefined) {
    const result = validatePersonName(payload.name_first, "First name");
    if (result.error) return { ok: false, status: 400, message: result.error };
    user.name_first = result.value;
  }
  if (payload.name_last !== undefined) {
    const result = validatePersonName(payload.name_last, "Last name");
    if (result.error) return { ok: false, status: 400, message: result.error };
    user.name_last = result.value;
  }
  if (payload.name_first !== undefined || payload.name_last !== undefined) {
    const fullName = [user.name_first, user.name_last].filter(Boolean).join(" ").trim();
    if (fullName) user.name = fullName;
  }
  if (suffixCheck) user.suffix = suffixCheck.value;
  if (proposedAlias !== null) {
    user.alias = proposedAlias || undefined;
    user.aliasDisplay = aliasDisplay || undefined;
  }
  if (payload.username !== undefined) {
    const username = sanitizeOptionalUsername(payload.username);
    if (!isValidUsername(username)) {
      return {
        ok: false,
        status: 400,
        message:
          "Username must be 3-30 chars and can only contain letters, numbers, _, ., -",
      };
    }

    if (username) {
      const existing = await User.findOne({
        username,
        _id: { $ne: user._id },
      }).select("_id");
      if (existing) {
        return {
          ok: false,
          status: 409,
          message: "Username is already taken.",
        };
      }
      user.username = username;
    } else {
      user.username = undefined;
    }
  }

  if (payload.phone !== undefined) {
    user.phone = proposedPhone;
  }

  if (payload.avatarUrl !== undefined) {
    const avatar = String(payload.avatarUrl || "").trim();
    if (!isAllowedAvatarUrl(avatar)) {
      return {
        ok: false,
        status: 400,
        message: "Invalid profile picture format.",
      };
    }
    user.avatarUrl = avatar;
  }

  if (payload.address !== undefined) {
    user.address = sanitizeText(payload.address, 220);
  }

  [
    ["municipality", 120],
    ["municipality_code", 40],
    ["submunicipality", 120],
    ["submunicipality_code", 40],
    ["thoroughfare", 180],
    ["property_block_lot", 120],
    ["apartment_unit", 120],
    ["landmark", 180],
    ["plus_code", 80],
    ["contact_method", 60],
    ["messenger_handle", 120],
    ["delivery_instructions", 220],
  ].forEach(([field, maxLength]) => {
    if (payload[field] !== undefined) {
      user[field] = sanitizeText(payload[field], maxLength);
    }
  });

  if (
    payload.billingAddress !== undefined &&
    payload.billingAddress &&
    typeof payload.billingAddress === "object"
  ) {
    const normalizedBillingAddress = {
      region: sanitizeText(payload.billingAddress.region, 120),
      province: sanitizeText(payload.billingAddress.province, 120),
      city: sanitizeText(payload.billingAddress.city, 120),
      barangay: sanitizeText(payload.billingAddress.barangay, 120),
      street: sanitizeText(payload.billingAddress.street, 180),
    };
    user.billingAddress = normalizedBillingAddress;
    user.address = formatAddressLine(normalizedBillingAddress) || user.address;
  }

  if (payload.email !== undefined) {
    if (!allowEmailChange) {
      return { ok: false, status: 403, message: "Only the SuperAdmin can change staff email addresses." };
    }
    const email = normalizeEmail(payload.email);
    if (!isValidEmail(email)) {
      return { ok: false, status: 400, message: "Enter a valid email address." };
    }
    const emailValidation = await validateEmailAddress(email);
    if (!emailValidation.ok) {
      return { ok: false, status: 400, message: emailValidation.message };
    }
    if (email === SHARED_DEMO_EMAIL && !canUseSharedDemoEmail(user, email)) {
      return { ok: false, status: 403, message: "This account is not approved to use the shared demo email." };
    }
    if (email !== normalizeEmail(user.email)) {
      if (email === SHARED_DEMO_EMAIL) {
        const sharedAccountCount = await User.countDocuments({ email, isDeleted: { $ne: true }, accountStatus: { $ne: "deleted" } });
        if (sharedAccountCount >= MAX_SHARED_DEMO_ACCOUNTS) {
          return { ok: false, status: 409, message: "The shared demo email has reached its 10-account limit." };
        }
      }
      const existing = await User.findOne({ email, _id: { $ne: user._id } });
      if (existing && !(canUseSharedDemoEmail(user, email) && canUseSharedDemoEmail(existing, email))) {
        return { ok: false, status: 409, message: "An account with this email address already exists." };
      }
      user.email = email;
    }
  }

  const technicianOnboardedAt =
    payload.technician_onboarded_at ?? payload.technicianOnboardedAt;
  if (technicianOnboardedAt !== undefined && user.role === "technician") {
    if (user.isFirstLogin) {
      return { ok: false, status: 409, message: "Set your password before completing technician setup." };
    }
    const completedAt = technicianOnboardedAt
      ? new Date(technicianOnboardedAt)
      : null;
    if (completedAt && Number.isNaN(completedAt.getTime())) {
      return {
        ok: false,
        status: 400,
        message: "Invalid technician onboarding completion date.",
      };
    }
    if (!completedAt) return { ok: false, status: 400, message: "Invalid technician onboarding completion date." };
    if (!user.technicianOnboardedAt) user.technicianOnboardedAt = new Date();
  }

  const customerOnboardedAt = payload.customer_onboarded_at ?? payload.customerOnboardedAt;
  if (customerOnboardedAt !== undefined && user.role === "customer") {
    if (!customerOnboardedAt || Number.isNaN(new Date(customerOnboardedAt).getTime())) {
      return { ok: false, status: 400, message: "Invalid customer onboarding completion date." };
    }
    // Record completion on the server once; profile updates cannot reset setup
    // or inject an arbitrary client-supplied completion timestamp.
    if (!user.customerOnboardedAt) user.customerOnboardedAt = new Date();
  }

  const hasProfileAddressUpdate = [
    "address",
    "billingAddress",
    "municipality",
    "submunicipality",
    "thoroughfare",
    "property_block_lot",
    "apartment_unit",
  ].some((field) => payload[field] !== undefined);
  if (hasProfileAddressUpdate) syncDefaultAddressFromProfile(user);

  return { ok: true };
};

const getProfile = async (req, res) => {
  return res.json({ user: req.authUser.toJSON() });
};

const getProfileById = async (req, res) => {
  const target = await User.findById(req.params.id);
  if (!target || target.isDeleted || target.accountStatus === "deleted") {
    return res.status(404).json({ message: "User not found" });
  }

  if (!canManageTargetProfile(req.authUser, target)) {
    return res.status(403).json({ message: "Forbidden" });
  }

  return res.json({ user: target.toJSON() });
};

const updateProfile = async (req, res) => {
  if (req.authUser.role === "admin" && containsProtectedAdminFields(req.body)) {
    return res.status(403).json({
      message: "Company, branch, role, and permission fields are managed by the SuperAdmin.",
    });
  }
  const result = await applyProfileUpdate(req.authUser, req.body || {}, {
    allowEmailChange: req.authUser.role === "superadmin",
  });
  if (!result.ok) {
    return res.status(result.status).json({ message: result.message });
  }

  await syncCustomerBranchFromDefault(req.authUser, req.authUser.addresses || []);
  await req.authUser.save();
  invalidateAuthCache(req.authUser.id);
  return res.json({ user: req.authUser.toJSON() });
};

const updateProfileById = async (req, res) => {
  const target = await User.findById(req.params.id);
  if (!target || target.isDeleted || target.accountStatus === "deleted") {
    return res.status(404).json({ message: "User not found" });
  }

  if (!canManageTargetProfile(req.authUser, target)) {
    return res.status(403).json({ message: "Forbidden" });
  }

  if (req.authUser.role === "admin" && containsProtectedAdminFields(req.body)) {
    return res.status(403).json({
      message: "Company, branch, role, and permission fields are managed by the SuperAdmin.",
    });
  }

  if (req.body?.unassignBranch !== undefined) {
    if (req.authUser.role !== "superadmin" || target.role !== "admin") {
      return res.status(403).json({ message: "Only SuperAdmin can remove branch assignments." });
    }
    const expectedBranch = req.body.unassignBranch;
    if (!BRANCHES.includes(expectedBranch) || Object.keys(req.body).length !== 1) {
      return res.status(400).json({ message: "Select one valid branch assignment to remove." });
    }
    if ((BRANCHES.includes(target.activeBranch) ? target.activeBranch : target.assignedBranch) !== expectedBranch) {
      return res.status(409).json({ message: "This branch assignment changed. Refresh the branch directory and try again." });
    }
    const updated = await User.findOneAndUpdate(
      {
        _id: target._id, role: "admin", isDeleted: { $ne: true }, accountStatus: { $ne: "deleted" },
        assignedBranch: target.assignedBranch ?? null, activeBranch: target.activeBranch ?? null,
      },
      { $set: { assignedBranch: "", activeBranch: "" }, $inc: { "security.sessionVersion": 1 } },
      { returnDocument: "after" },
    );
    if (!updated) return res.status(409).json({ message: "This branch assignment changed. Refresh the branch directory and try again." });
    invalidateAuthCache(target.id);
    return res.json({ user: updated.toJSON() });
  }

  if (req.body?.assignedBranch !== undefined || req.body?.activeBranch !== undefined) {
    if (req.authUser.role !== "superadmin" || target.role !== "admin") {
      return res.status(403).json({ message: "Only SuperAdmin can assign branch administrators." });
    }
    const assignedBranch = String(req.body.assignedBranch || "").trim();
    if (!BRANCHES.includes(assignedBranch) || (req.body.activeBranch !== undefined && req.body.activeBranch !== assignedBranch)) {
      return res.status(400).json({ message: "Select one valid branch for this administrator." });
    }
    const conflict = await User.exists({ _id: { $ne: target._id }, role: "admin", assignedBranch, isDeleted: { $ne: true }, accountStatus: { $nin: ["disabled", "deleted"] } });
    if (conflict) return res.status(409).json({ message: `${assignedBranch} already has an active administrator. Reassign that account explicitly before assigning another.` });
    target.assignedBranch = assignedBranch;
    target.activeBranch = assignedBranch;
  }

  if (req.body?.serviceQuota !== undefined) {
    if (target.role !== "technician") {
      return res.status(400).json({ message: "Service Quota can only be set for a technician account." });
    }
    const serviceQuota = normalizeServiceQuota(req.body.serviceQuota);
    if (!serviceQuota) {
      return res.status(400).json({ message: "Service Quota must be a whole number from 1 to 50." });
    }
    target.serviceQuota = serviceQuota;
  }

  const result = await applyProfileUpdate(target, req.body || {}, {
    allowEmailChange: req.authUser.role === "superadmin" && ["admin", "technician"].includes(target.role),
  });
  if (!result.ok) {
    return res.status(result.status).json({ message: result.message });
  }

  await syncCustomerBranchFromDefault(target, target.addresses || []);
  await target.save();
  invalidateAuthCache(target.id);
  return res.json({ user: target.toJSON() });
};

const listAddresses = async (req, res) => {
  let addresses = Array.isArray(req.authUser.addresses)
    ? req.authUser.addresses
    : [];

  // Accounts created before saved addresses were introduced still have the
  // sign-up/profile address fields. Materialize that same address as the
  // default checkout address instead of asking the customer to enter it again.
  if (addresses.length === 0 && hasLegacyAddressData(req.authUser)) {
    syncDefaultAddressFromProfile(req.authUser);
    await syncCustomerBranchFromDefault(req.authUser, req.authUser.addresses || []);
    await req.authUser.save();
    addresses = req.authUser.addresses || [];
  }

  addresses = withDeliveryPhones(addresses, req.authUser.phone);

  if (req.query?.resolveDeliveryBranch === "true") {
    const address = addresses.find((item) => item.isDefault) || addresses[0];
    const branch = address ? await resolveConfiguredBranch(address) : null;
    return res.json({ addresses, deliveryBranch: branch?.name || "" });
  }
  return res.json({ addresses });
};

const addAddress = async (req, res) => {
  const normalizedAddress = sanitizeAddressPayload(req.body || {});
  const validationErrors = validateAddress(normalizedAddress);
  if (validationErrors) {
    return res.status(400).json({ errors: validationErrors });
  }

  const user = req.authUser;
  const nextAddresses = Array.isArray(user.addresses)
    ? [...user.addresses]
    : [];
  if (nextAddresses.length >= MAX_SAVED_ADDRESSES) {
    return res.status(409).json({ message: `You can save up to ${MAX_SAVED_ADDRESSES} delivery addresses.` });
  }
  const shouldSetDefault =
    normalizedAddress.isDefault || nextAddresses.length === 0;
  nextAddresses.push({ ...normalizedAddress, isDefault: shouldSetDefault });
  normalizeDefaultAddress(
    nextAddresses,
    shouldSetDefault ? nextAddresses.length - 1 : -1,
  );
  user.addresses = nextAddresses;
  syncPrimaryAddressFromDefault(user, nextAddresses);
  await syncCustomerBranchFromDefault(user, nextAddresses);

  await user.save();
  return res.status(201).json({ addresses: withDeliveryPhones(user.addresses, user.phone) });
};

const updateAddress = async (req, res) => {
  const addressId = String(req.params.addressId || "").trim();
  const user = req.authUser;
  const nextAddresses = Array.isArray(user.addresses)
    ? [...user.addresses]
    : [];
  const index = nextAddresses.findIndex(
    (item) => String(item._id) === addressId,
  );
  if (index < 0) {
    return res.status(404).json({ message: "Address not found" });
  }

  const normalizedAddress = sanitizeAddressPayload(req.body || {});
  const validationErrors = validateAddress(normalizedAddress);
  if (validationErrors) {
    return res.status(400).json({ errors: validationErrors });
  }

  nextAddresses[index] = {
    ...nextAddresses[index].toObject(),
    ...normalizedAddress,
  };
  normalizeDefaultAddress(
    nextAddresses,
    normalizedAddress.isDefault ? index : -1,
  );
  user.addresses = nextAddresses;
  syncPrimaryAddressFromDefault(user, nextAddresses);
  await syncCustomerBranchFromDefault(user, nextAddresses);

  await user.save();
  return res.json({ addresses: withDeliveryPhones(user.addresses, user.phone) });
};

const deleteAddress = async (req, res) => {
  const addressId = String(req.params.addressId || "").trim();
  const user = req.authUser;
  const current = Array.isArray(user.addresses) ? user.addresses : [];
  const nextAddresses = current.filter(
    (item) => String(item._id) !== addressId,
  );

  if (nextAddresses.length === current.length) {
    return res.status(404).json({ message: "Address not found." });
  }

  normalizeDefaultAddress(nextAddresses);
  user.addresses = nextAddresses;
  syncPrimaryAddressFromDefault(user, nextAddresses);
  await syncCustomerBranchFromDefault(user, nextAddresses);
  await user.save();
  return res.json({ addresses: withDeliveryPhones(user.addresses, user.phone) });
};

const setDefaultAddress = async (req, res) => {
  const addressId = String(req.params.addressId || "").trim();
  const user = req.authUser;
  const nextAddresses = Array.isArray(user.addresses)
    ? [...user.addresses]
    : [];
  const exists = nextAddresses.some((item) => String(item._id) === addressId);
  if (!exists) {
    return res.status(404).json({ message: "Address not found." });
  }

  nextAddresses.forEach((item) => {
    item.isDefault = String(item._id) === addressId;
  });
  user.addresses = nextAddresses;
  syncPrimaryAddressFromDefault(user, nextAddresses);
  await syncCustomerBranchFromDefault(user, nextAddresses);
  await user.save();
  return res.json({ addresses: withDeliveryPhones(user.addresses, user.phone) });
};

const updateSettings = async (req, res) => {
  const payload = req.body || {};
  if (req.authUser.role === "admin" && containsProtectedAdminFields(payload)) {
    return res.status(403).json({
      message: "Currency, company, branch, role, and permission fields are read-only for Admin accounts.",
    });
  }
  const preferencesPayload = payload.preferences || payload;
  const privacyPayload = payload.privacy || payload;
  const notificationsPayload = payload.notifications || payload;

  req.authUser.preferences = normalizePreferences(
    req.authUser.preferences?.toObject?.() || req.authUser.preferences || {},
    preferencesPayload,
  );
  req.authUser.privacy = normalizePrivacy(
    req.authUser.privacy?.toObject?.() || req.authUser.privacy || {},
    privacyPayload,
  );
  req.authUser.notifications = normalizeNotifications(
    req.authUser.notifications?.toObject?.() ||
      req.authUser.notifications ||
      {},
    notificationsPayload,
  );

  await req.authUser.save();
  return res.json({ user: req.authUser.toJSON() });
};

const updatePreferences = async (req, res) => {
  if (req.authUser.role === "admin" && containsProtectedAdminFields(req.body)) {
    return res.status(403).json({ message: "Currency and company settings are read-only for Admin accounts." });
  }
  req.authUser.preferences = normalizePreferences(
    req.authUser.preferences?.toObject?.() || req.authUser.preferences || {},
    req.body || {},
  );
  await req.authUser.save();
  return res.json({ user: req.authUser.toJSON() });
};

const updatePrivacy = async (req, res) => {
  req.authUser.privacy = normalizePrivacy(
    req.authUser.privacy?.toObject?.() || req.authUser.privacy || {},
    req.body || {},
  );
  await req.authUser.save();
  return res.json({ user: req.authUser.toJSON() });
};

const updateNotifications = async (req, res) => {
  req.authUser.notifications = normalizeNotifications(
    req.authUser.notifications?.toObject?.() ||
      req.authUser.notifications ||
      {},
    req.body || {},
  );
  await req.authUser.save();
  return res.json({ user: req.authUser.toJSON() });
};

const changePassword = async (req, res) => {
  const {
    currentPassword,
    newPassword,
    alias,
    phone,
    technicianOnboardedAt,
  } = req.body || {};
  if (!newPassword) {
    return res.status(400).json({ message: "New password is required" });
  }

  // First login: allow password change without current password
  if (
    req.authUser.isFirstLogin &&
    ["admin", "technician"].includes(req.authUser.role)
  ) {
    const passwordError = validateAccountPassword(newPassword, [...getPasswordIdentity(req.authUser), alias]);
    if (passwordError) return res.status(400).json({ message: passwordError, fields: { newPassword: passwordError } });
    if (req.authUser.passwordHash && await bcrypt.compare(newPassword, req.authUser.passwordHash)) {
      return res.status(400).json({ message: "New password must be different from your initial password." });
    }
    if (req.authUser.role === "technician") {
      const contactPhone = phone === undefined ? req.authUser.phone : phone;
      if (!isValidPhMobile(contactPhone)) {
        return res.status(400).json({ message: "Enter a Philippine mobile number such as 09123456789 or +639123456789 to complete technician setup." });
      }
      const profileResult = await applyProfileUpdate(req.authUser, {
        alias,
        phone: contactPhone,
      });
      if (!profileResult.ok) {
        return res
          .status(profileResult.status)
          .json({ message: profileResult.message });
      }
    }
    req.authUser.passwordHash = await bcrypt.hash(String(newPassword), 10);
    req.authUser.isFirstLogin = false;
    if (req.authUser.role === "technician" && !req.authUser.technicianOnboardedAt) {
      req.authUser.technicianOnboardedAt = new Date();
    }
    await req.authUser.save();
    return res.json({
      message: "Password changed successfully.",
      user: req.authUser.toJSON(),
    });
  }

  // Normal password change
  if (!currentPassword) {
    return res
      .status(400)
      .json({ message: "Current password and new password are required" });
  }
  if (!req.authUser.passwordHash) {
    return res
      .status(400)
      .json({
        message:
          "This account uses OAuth. Set a local password from account recovery flow.",
      });
  }
  const valid = await bcrypt.compare(
    String(currentPassword),
    req.authUser.passwordHash,
  );
  if (!valid) {
    return res.status(400).json({ message: "Current password is incorrect" });
  }
  const passwordError = validateAccountPassword(newPassword, getPasswordIdentity(req.authUser));
  if (passwordError) return res.status(400).json({ message: passwordError, fields: { newPassword: passwordError } });
  if (String(currentPassword) === String(newPassword)) {
    return res
      .status(400)
      .json({
        message: "New password must be different from current password",
      });
  }
  req.authUser.passwordHash = await bcrypt.hash(String(newPassword), 10);
  req.authUser.security = req.authUser.security || {};
  req.authUser.security.sessionVersion = Number(req.authUser.security.sessionVersion || 0) + 1;
  await req.authUser.save();
  invalidateAuthCache(req.authUser._id || req.authUser.id);
  return res.json({
    message: "Password changed successfully",
    user: req.authUser.toJSON(),
    token: signUserAccessToken(req.authUser),
  });
};

const anonymizeRelatedData = async (userId, session) => {
  const maskedName = "Deleted User";
  const userIdText = String(userId);
  await Order.updateMany(
    { customer: userId },
    {
      $set: {
        customer: null,
        customerName: maskedName,
        "address.name": maskedName,
        "address.phone": "",
        "address.street": "Removed with deleted account",
        "address.barangay": "",
        "address.city": "",
        "address.province": "",
        "address.region": "",
        "address.postalCode": "",
      },
    },
    { session },
  );
  await Unit.updateMany(
    { customer: userId },
    {
      $set: {
        customerName: maskedName,
        status: "retired",
        "warranty.status": "void",
      },
    },
    { session },
  );
  await ServiceRequest.updateMany(
    { $or: [{ createdBy: userId }, { customerId: userIdText }] },
    {
      $set: {
        customer: maskedName,
        customerEmail: "",
        customerPhone: "",
        address: "Removed with deleted account",
      },
      $unset: {
        "payload.customerEmail": "",
        "payload.customerPhone": "",
        "payload.address": "",
      },
    },
    { session },
  );
  await Task.updateMany(
    { $or: [{ customerId: userIdText }, { "payload.customerId": userIdText }, { "payload.userId": userIdText }] },
    {
      $set: {
        customer: maskedName,
        customerEmail: "",
        customerPhone: "",
        address: "Removed with deleted account",
      },
      $unset: {
        "payload.customerEmail": "",
        "payload.customerPhone": "",
        "payload.address": "",
      },
    },
    { session },
  );
  await ContactMessage.updateMany(
    { customer: userId },
    [{
      $set: {
        hiddenFromOperationalInbox: true,
        customerName: maskedName,
        email: "",
        phone: "",
        subject: "Deleted account conversation",
        message: "Message removed with deleted account.",
        adminReply: "",
        timeline: {
          $map: {
            input: { $cond: [{ $isArray: "$timeline" }, "$timeline", []] },
            as: "event",
            in: { $mergeObjects: ["$$event", { note: "Conversation removed with deleted account.", actorName: maskedName }] },
          },
        },
      },
    }],
    { session },
  );
  await Notification.deleteMany({ user: userId }, { session });
};

const ACCOUNT_DELETION_EVENTS = [
  "account_deletion_requested", "account_deletion_approved", "account_deletion_rejected",
];
const ACCOUNT_DIRECTORY_FIELDS = "username alias aliasDisplay email createdAt role accountStatus +deletionRequest";
const existingAccount = { isDeleted: { $ne: true }, accountStatus: { $ne: "deleted" } };
const pageNumber = (value) => Math.min(100000, Math.max(1, Math.floor(Number(value) || 1)));
const ACCOUNT_PAGE_SIZE = 25;

const deletionEligibilityError = (user) => {
  if (user.role === "superadmin") return "Superadmin accounts are protected from this deletion workflow.";
  if (isProtectedDemoStaff(user)) return "This seeded presentation account is protected and cannot be deleted.";
  return "";
};

const accountUsername = (user) => user?.aliasDisplay || user?.alias || user?.username || "";
const accountSummary = (user) => ({
  id: String(user._id),
  username: accountUsername(user),
  email: user.email || "",
  role: user.role,
  createdAt: user.createdAt || null,
  status: user.accountStatus || "active",
  deletionRequestedAt: user.deletionRequest?.requestedAt || null,
  deletionRequestId: user.deletionRequest?._id ? String(user.deletionRequest._id) : null,
  deletionRestriction: deletionEligibilityError(user),
});

const accountDirectoryFilter = (query) => {
  const role = typeof query.role === "string" ? query.role : "";
  const search = sanitizeText(query.search, 254);
  const filter = { ...existingAccount };
  if (role) {
    if (!User.schema.path("role").enumValues.includes(role)) return null;
    filter.role = role;
  }
  if (search) {
    const match = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    filter.$or = ["username", "alias", "email"].map((field) => ({ [field]: match }));
  }
  return filter;
};

const listAccountDirectory = async (req, res) => {
  res.set("Cache-Control", "no-store");
  const page = pageNumber(req.query.page);
  const filter = accountDirectoryFilter(req.query);
  if (!filter) return res.status(400).json({ message: "Invalid account role." });
  if (req.query.pending === "true") filter["deletionRequest.requestedAt"] = { $exists: true };

  const [accounts, total, pendingCount] = await Promise.all([
    User.find(filter).select(ACCOUNT_DIRECTORY_FIELDS)
      .sort(req.query.pending === "true" ? { "deletionRequest.requestedAt": 1, _id: 1 } : { createdAt: -1, _id: -1 })
      .skip((page - 1) * ACCOUNT_PAGE_SIZE).limit(ACCOUNT_PAGE_SIZE).lean(),
    User.countDocuments(filter),
    User.countDocuments({ ...existingAccount, "deletionRequest.requestedAt": { $exists: true } }),
  ]);
  return res.json({ accounts: accounts.map(accountSummary), page, pageSize: ACCOUNT_PAGE_SIZE, total, pendingCount });
};

const listAccountHistory = async (req, res, page) => {
  const filter = accountDirectoryFilter(req.query);
  if (!filter) return res.status(400).json({ message: "Invalid account role." });
  const [accounts, total] = await Promise.all([
    User.find(filter).select("username alias aliasDisplay email role createdAt lastLogin")
      .sort({ createdAt: -1, _id: -1 }).skip((page - 1) * ACCOUNT_PAGE_SIZE).limit(ACCOUNT_PAGE_SIZE).lean(),
    User.countDocuments(filter),
  ]);
  return res.json({
    accounts: accounts.map((account) => ({
      id: String(account._id),
      username: accountUsername(account),
      email: account.email || "",
      role: account.role,
      createdAt: account.createdAt || null,
      lastLogin: account.lastLogin || null,
    })),
    page, pageSize: ACCOUNT_PAGE_SIZE, total,
  });
};

const listAccountAudit = async (req, res) => {
  res.set("Cache-Control", "no-store");
  const page = pageNumber(req.query.page);
  const scope = req.query.scope ?? "deletion";
  if (scope === "history") return listAccountHistory(req, res, page);
  if (scope !== "system" && scope !== "deletion") {
    return res.status(400).json({ message: "Invalid audit view." });
  }
  const system = scope === "system";
  const filter = system ? {} : { entityType: "user", action: { $in: ACCOUNT_DELETION_EVENTS } };
  const fields = "action user entityId changeDetails.after.role createdAt" + (system ? " entityType branch description" : "");
  const [logs, total] = await Promise.all([
    AuditLog.find(filter).select(fields)
      .sort({ createdAt: -1, _id: -1 })
      .skip((page - 1) * ACCOUNT_PAGE_SIZE).limit(ACCOUNT_PAGE_SIZE).lean(),
    AuditLog.countDocuments(filter),
  ]);
  const accountIds = [...new Set(logs.flatMap((log) => [log.user, !system || log.entityType === "user" ? log.entityId : null])
    .filter(Boolean).map(String))];
  const identities = accountIds.length ? await User.find({ _id: { $in: accountIds }, ...existingAccount })
    .select("username alias aliasDisplay").lean() : [];
  const usernames = new Map(identities.map((account) => [String(account._id), accountUsername(account)]));
  return res.json({
    logs: logs.map((log) => {
      const entityId = log.entityId ? String(log.entityId) : "";
      const accountId = !system || log.entityType === "user" ? entityId : "";
      return {
        id: String(log._id),
        action: log.action,
        actor: usernames.get(String(log.user)) || "",
        actorId: log.user ? String(log.user) : "",
        accountId,
        username: usernames.get(accountId) || "",
        role: log.changeDetails?.after?.role || "",
        timestamp: log.createdAt,
        ...(system ? {
          entityType: log.entityType || "",
          entityId,
          branch: log.branch || "",
          description: log.description || "",
        } : {}),
      };
    }),
    page, pageSize: ACCOUNT_PAGE_SIZE, total,
  });
};

const deletionStatus = async (req, res) => {
  res.set("Cache-Control", "no-store");
  const target = await User.findOne({ _id: req.authUser._id, ...existingAccount }).select(ACCOUNT_DIRECTORY_FIELDS).lean();
  if (!target) {
    return res.status(404).json({ message: "User not found." });
  }
  if (target.deletionRequest?.requestedAt) {
    return res.json({ status: "pending", requestedAt: target.deletionRequest.requestedAt });
  }
  const lastEvent = await AuditLog.findOne({ entityId: target._id, action: { $in: ACCOUNT_DELETION_EVENTS } })
    .select("action").sort({ createdAt: -1, _id: -1 }).lean();
  return res.json({
    status: lastEvent?.action === "account_deletion_rejected" ? "rejected" : "none",
    restriction: deletionEligibilityError(target),
    requiresPassword: Boolean(req.authUser.passwordHash),
  });
};

const recordDeletionEvent = (action, target, actorId, requestId, session) => new AuditLog({
  action,
  user: actorId,
  entityType: "user",
  entityId: target._id,
  branch: target.assignedBranch || target.activeBranch || "",
  changeDetails: { after: { role: target.role, requestId: String(requestId) } },
}).save({ session });

const accountTransaction = async (action) => {
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(() => action(session));
  } finally {
    await session.endSession();
  }
};

const submitDeletionRequest = async (req, res, targetId, selfRequest) => {
  if (!mongoose.isObjectIdOrHexString(targetId)) return res.status(404).json({ message: "User not found." });
  if (selfRequest && String(req.body?.confirmText || "").trim().toUpperCase() !== "DELETE") {
    return res.status(400).json({ message: "Please type DELETE to confirm your request." });
  }

  const result = await accountTransaction(async (session) => {
    const target = await User.findOne({ _id: targetId, ...existingAccount }).select("+deletionRequest").session(session);
    if (!target) return { statusCode: 404, message: "User not found." };
    if (!canManageTargetProfile(req.authUser, target)) return { statusCode: 403, message: "Forbidden." };
    const restriction = deletionEligibilityError(target);
    if (restriction) return { statusCode: 409, message: restriction };
    if (selfRequest && target.passwordHash) {
      const password = req.body?.password;
      if (typeof password !== "string" || !password || password.length > 128) {
        return { statusCode: 400, message: "Enter your current password to submit this request." };
      }
      if (!(await bcrypt.compare(password, target.passwordHash))) {
        return { statusCode: 400, message: "Incorrect current password." };
      }
    }
    if (target.deletionRequest?.requestedAt) return { requestedAt: target.deletionRequest.requestedAt };
    const requestedAt = new Date();
    const requestId = new mongoose.Types.ObjectId();
    await User.updateOne({ _id: target._id }, {
      $set: { deletionRequest: { _id: requestId, requestedAt, requestedBy: req.authUser._id } },
    }, { session, runValidators: true });
    await recordDeletionEvent("account_deletion_requested", target, req.authUser._id, requestId, session);
    return { requestedAt, created: true };
  });
  if (result.statusCode) return res.status(result.statusCode).json({ message: result.message });
  if (result.created) {
    await notifyOperationalStaff({
      title: "Account deletion request",
      message: "A new request is ready for review in Dashboard → Account Management.",
      type: "account",
      category: "account_deletion",
      route: "/superadmin/dashboard?tab=accounts&view=pending",
      targetId: String(targetId),
      targetType: "user",
      dedupeKey: `account-deletion:${targetId}:${result.requestedAt.toISOString()}`,
      roles: ["superadmin"],
    }).catch((error) => console.warn("Unable to notify Superadmin of a deletion request:", error.message));
  }
  return res.status(result.created ? 202 : 200).json({
    status: "pending", requestedAt: result.requestedAt, message: "Account deletion request pending Superadmin review.",
  });
};

const deleteAccount = (req, res) => submitDeletionRequest(req, res, req.authUser._id, true);
const deleteUserById = (req, res) => submitDeletionRequest(req, res, req.params.id, false);

const applyApprovedDeletion = async (target, session) => {
  const userId = target._id;
  await anonymizeRelatedData(userId, session);
  if (String(env.accountDeleteMode).toLowerCase() === "hard") {
    await target.deleteOne({ session });
    return;
  }

  target.set({
    email: `deleted_${String(userId)}@deleted.local`,
    username: undefined,
    alias: undefined,
    aliasDisplay: undefined,
    googleId: undefined,
    name: "Deleted User",
    name_first: "Deleted",
    name_last: "User",
    suffix: "",
    phone: undefined,
    passwordHash: "",
    avatarUrl: "",
    address: "",
    municipality: "",
    municipality_code: "",
    submunicipality: "",
    submunicipality_code: "",
    thoroughfare: "",
    property_block_lot: "",
    apartment_unit: "",
    landmark: "",
    delivery_instructions: "",
    billingAddress: {},
    location: undefined,
    addresses: [],
    expoPushTokens: [],
    privacy: normalizePrivacy({}, {
      profileVisibility: "private", showEmail: false, showPhone: false, activityStatus: false, dataSharing: false,
    }),
    notifications: normalizeNotifications({}, {
      email: false, inApp: false, push: false, sms: false, accountUpdates: false,
      orderUpdates: false, systemAlerts: false, promotions: false, serviceUpdates: false,
    }),
    accountStatus: "deleted",
    isDeleted: true,
    deletedAt: new Date(),
    deletionRequest: undefined,
  });
  await target.save({ session, validateModifiedOnly: true });
};

const reviewDeletionRequest = async (req, res) => {
  if (req.authUser.role !== "superadmin") return res.status(403).json({ message: "Forbidden." });
  const { id } = req.params;
  const { decision, requestId } = req.body || {};
  if (!mongoose.isObjectIdOrHexString(id)) return res.status(404).json({ message: "User not found." });
  if (!["approve", "reject"].includes(decision)) return res.status(400).json({ message: "Choose Approve or Reject." });
  // Match the reviewed request, so a stale browser cannot act on a new request.
  if (typeof requestId !== "string" || !mongoose.isObjectIdOrHexString(requestId)) {
    return res.status(400).json({ message: "Refresh the deletion queue and select the request again." });
  }

  const result = await accountTransaction(async (session) => {
    const target = await User.findOne({ _id: id, ...existingAccount }).select("+deletionRequest").session(session);
    if (!target || String(target.deletionRequest?._id) !== requestId) {
      return { statusCode: 409, message: "This request has already changed. Refresh the deletion queue." };
    }
    const restriction = deletionEligibilityError(target);
    if (decision === "approve" && restriction) return { statusCode: 409, message: restriction };
    if (decision === "approve") {
      await applyApprovedDeletion(target, session);
    } else {
      await User.updateOne({ _id: target._id }, { $unset: { deletionRequest: "" } }, { session });
    }
    const status = decision === "approve" ? "approved" : "rejected";
    await recordDeletionEvent(`account_deletion_${status}`, target, req.authUser._id, requestId, session);
    return { status };
  });

  if (result.statusCode) return res.status(result.statusCode).json({ message: result.message });
  if (result.status === "approved") invalidateAuthCache(id);
  return res.json(result);
};

const listUsers = async (req, res) => {
  const role = String(req.query.role || "").trim();
  const locked = req.query.locked;

  const query = { isDeleted: { $ne: true }, accountStatus: { $ne: "deleted" } };
  if (role) query.role = role;
  if (locked === "true") query.lockoutUntil = { $gt: new Date() };

  // Admin can only list customers and technicians.
  if (req.authUser.role === "admin") {
    query.role = role || { $in: ["customer", "technician"] };
    if (role && !["customer", "technician"].includes(role)) {
      return res.status(403).json({ message: "Forbidden" });
    }
    query.$or = [
      { activeBranch: req.activeBranch },
      { assignedBranch: req.activeBranch },
    ];
  }

  const users = await User.find(query).sort({ createdAt: -1 }).limit(500);
  return res.json({ users: users.map((u) => u.toJSON()) });
};

const unlockUser = async (req, res) => {
  const user = await User.findById(req.params.id);
  if (!user || user.isDeleted || user.accountStatus === "deleted") {
    return res.status(404).json({ message: "User not found" });
  }

  if (!canManageTargetProfile(req.authUser, user)) {
    return res.status(403).json({ message: "Forbidden" });
  }

  user.failedLoginAttempts = 0;
  user.lockoutUntil = null;
  await user.save();
  await notifyOperationalStaff({
    title: "User account unlocked",
    message: `${user.name || user.email || "A user"} was unlocked by ${req.authUser.name || req.authUser.email || "an administrator"}.`,
    type: "security",
    category: "account_access",
    severity: "warning",
    targetId: String(user._id),
    targetType: "user",
    dedupeKey: `user-unlocked:${user._id}:${Date.now()}`,
    roles: ["superadmin"],
  });
  return res.json({ user: user.toJSON() });
};

const updateUserStatus = async (req, res) => {
  const user = await User.findById(req.params.id);
  if (!user || user.isDeleted || user.accountStatus === "deleted") {
    return res.status(404).json({ message: "User not found" });
  }

  if (!canManageTargetProfile(req.authUser, user)) {
    return res.status(403).json({ message: "Forbidden" });
  }

  const nextStatus = String(req.body?.status || "")
    .trim()
    .toLowerCase();
  if (!nextStatus || !["active", "disabled"].includes(nextStatus)) {
    return res.status(400).json({ message: "Invalid status" });
  }

  if (nextStatus === "disabled" && isProtectedDemoStaff(user)) {
    return res.status(409).json({
      message: "This seeded presentation account must remain active.",
    });
  }

  user.accountStatus = nextStatus;
  await user.save();
  await notifyOperationalStaff({
    title: "User account status changed",
    message: `${user.name || user.email || "A user"} was ${nextStatus} by ${req.authUser.name || req.authUser.email || "an administrator"}.`,
    type: "security",
    category: "account_access",
    severity: nextStatus === "disabled" ? "warning" : "info",
    targetId: String(user._id),
    targetType: "user",
    dedupeKey: `user-status:${user._id}:${nextStatus}:${Date.now()}`,
    roles: ["superadmin"],
  });
  return res.json({ user: user.toJSON() });
};

const shouldCreateInAppNotification = (user, type = "system") => {
  if (!user) return false;
  const notifications =
    user.notifications?.toObject?.() || user.notifications || {};
  // In-app and push delivery are independent preferences. Turning push off
  // must not remove notifications from the in-app notification centre.
  if (notifications.inApp === false) return false;
  if (!NOTIFICATION_TYPES.includes(type)) return true;
  if (type === "account" && notifications.accountUpdates === false)
    return false;
  if (type === "order" && notifications.orderUpdates === false) return false;
  if (type === "system" && notifications.systemAlerts === false) return false;
  return true;
};

const updateLocation = async (req, res) => {
  const location = req.body?.location;
  if (!location || typeof location !== "object") {
    return res.status(400).json({ message: "Location data is required" });
  }

  // Validate coordinates if provided
  if (location.coordinates) {
    const { latitude, longitude, accuracy } = location.coordinates;
    if (latitude !== null && (latitude < -90 || latitude > 90)) {
      return res
        .status(400)
        .json({
          message: "Invalid latitude. Must be between -90 and 90 degrees.",
        });
    }
    if (longitude !== null && (longitude < -180 || longitude > 180)) {
      return res
        .status(400)
        .json({
          message: "Invalid longitude. Must be between -180 and 180 degrees.",
        });
    }
    if (accuracy !== null && accuracy < 0) {
      return res
        .status(400)
        .json({ message: "Invalid accuracy. Must be non-negative." });
    }
  }

  // Normalize location data
  const normalizedLocation = {
    coordinates: location.coordinates
      ? {
          latitude: location.coordinates.latitude,
          longitude: location.coordinates.longitude,
          accuracy: location.coordinates.accuracy,
          timestamp: location.coordinates.timestamp || new Date().toISOString(),
        }
      : undefined,
    address: location.address
      ? {
          region: sanitizeText(location.address.region, 120),
          province: sanitizeText(location.address.province, 120),
          city: sanitizeText(location.address.city, 120),
          barangay: sanitizeText(location.address.barangay, 120),
          street: sanitizeText(location.address.street, 180),
          postalCode: sanitizeText(location.address.postalCode, 10),
        }
      : undefined,
    source: ["gps", "manual", "ip"].includes(location.source)
      ? location.source
      : "manual",
    capturedAt: new Date(),
  };

  // Remove undefined fields
  if (!normalizedLocation.coordinates) {
    delete normalizedLocation.coordinates;
  }
  if (!normalizedLocation.address) {
    delete normalizedLocation.address;
  }

  req.authUser.location = normalizedLocation;
  await req.authUser.save();

  return res.json({
    message: "Location updated successfully",
    location: req.authUser.location,
  });
};

module.exports = {
  listUsers,
  getProfile,
  getProfileById,
  updateProfile: withIdentityConflict(updateProfile),
  updateProfileById: withIdentityConflict(updateProfileById),
  updateLocation,
  listAddresses,
  addAddress,
  updateAddress,
  deleteAddress,
  setDefaultAddress,
  updateSettings,
  updatePreferences,
  updatePrivacy,
  updateNotifications,
  changePassword: withIdentityConflict(changePassword),
  deleteAccount,
  listAccountDirectory,
  listAccountAudit,
  deletionStatus,
  reviewDeletionRequest,
  deleteUserById,
  unlockUser,
  updateUserStatus,
  shouldCreateInAppNotification,
};
