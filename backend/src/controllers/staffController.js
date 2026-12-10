const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const User = require("../models/User");
const { validatePersonName } = require("../domain/personNameValidation");
const { canSendEmail, sendEmail } = require("../utils/email");
const { BRANCHES } = require("../domain/branchRouting");
const { withIdentityConflict } = require("../utils/optionalIdentity");
const { normalizeServiceQuota } = require("../domain/technicianServiceQuota");
const { validateEmailAddress } = require("../services/emailDomainPolicyService");
const { MAX_SHARED_DEMO_ACCOUNTS, SHARED_DEMO_EMAIL } = require("../domain/demoStaffPolicy");

const credentialPart = (value = "") => String(value)
  .normalize("NFD")
  .replace(/[\u0300-\u036f]/g, "")
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, ".")
  .replace(/^\.+|\.+$/g, "")
  .replace(/\.{2,}/g, ".");

const buildTechnicianCredentials = ({ branch, loginName, nameFirst }) => {
  const branchPart = credentialPart(branch);
  const namePart = credentialPart(loginName || nameFirst);
  return {
    branchPart,
    namePart,
    loginIdentifier: branchPart && namePart ? `tech.${branchPart}.${namePart}` : "",
    defaultPassword: branchPart && namePart ? `${branchPart}.${namePart}` : "",
  };
};

const buildSharedDemoAdminLoginId = (branch) => {
  const branchPart = credentialPart(branch);
  if (!branchPart) {
    return `admin.branch-${crypto.createHash("sha256").update(branch).digest("hex").slice(0, 6)}`;
  }
  if (branchPart.length <= 24) return `admin.${branchPart}`;
  const suffix = crypto.createHash("sha256").update(branch).digest("hex").slice(0, 6);
  return `admin.${branchPart.slice(0, 17)}-${suffix}`;
};

// Only Super Admin can create staff
const createStaff = async (req, res) => {
  if (req.authUser.role !== "superadmin") {
    return res.status(403).json({ message: "Only Super Admin can create staff accounts." });
  }
  const { email, name_first, name_last, role, branch, loginName, serviceQuota } = req.body;
  const firstNameResult = validatePersonName(name_first, "First name");
  const lastNameResult = validatePersonName(name_last, "Last name");
  if (firstNameResult.error || lastNameResult.error) {
    return res.status(400).json({ message: firstNameResult.error || lastNameResult.error });
  }
  const firstName = firstNameResult.value;
  const lastName = lastNameResult.value;
  if (!role) {
    return res.status(400).json({ message: "Missing required fields." });
  }
  if (!['admin', 'technician'].includes(role)) {
    return res.status(400).json({ message: "Role must be Admin or Technician." });
  }
  if (!branch || !BRANCHES.includes(branch)) {
    return res.status(400).json({ message: "A valid branch is required." });
  }

  if (role === "admin") {
    const existingBranchAdmin = await User.exists({ role: "admin", assignedBranch: branch, isDeleted: { $ne: true }, accountStatus: { $nin: ["disabled", "deleted"] } });
    if (existingBranchAdmin) {
      return res.status(409).json({ message: `${branch} already has an active administrator. Reassign or disable that account first.` });
    }
  }

  if (role === "technician") {
    const normalizedServiceQuota = normalizeServiceQuota(serviceQuota);
    if (!normalizedServiceQuota) {
      return res.status(400).json({
        message: "Service Quota is required for a technician account and must be a whole number from 1 to 50.",
      });
    }
    const credentials = buildTechnicianCredentials({
      branch,
      loginName,
      nameFirst: firstName,
    });
    if (!credentials.namePart || credentials.namePart.length < 2) {
      return res.status(400).json({
        message: "Enter a technician login name with at least 2 letters or numbers.",
      });
    }
    if (credentials.loginIdentifier.length > 30) {
      return res.status(400).json({
        message: "The technician login name is too long for this branch.",
      });
    }
    if (credentials.defaultPassword.length > 25) {
      return res.status(400).json({
        message: "The generated default password exceeds 25 characters. Use a shorter login name.",
      });
    }

    const existingTechnician = await User.findOne({
      $or: [
        { username: credentials.loginIdentifier },
        { alias: credentials.loginIdentifier },
      ],
    });
    if (existingTechnician) {
      return res.status(409).json({
        message: `Login ID ${credentials.loginIdentifier} already exists. Use another login name.`,
      });
    }

    const passwordHash = await bcrypt.hash(credentials.defaultPassword, 10);
    const user = await User.create({
      username: credentials.loginIdentifier,
      alias: credentials.loginIdentifier,
      name_first: firstName,
      name_last: lastName,
      name: `${firstName} ${lastName}`.trim(),
      passwordHash,
      role: "technician",
      registrationDevice: { platform: "staff_created" },
      assignedBranch: branch,
      activeBranch: branch,
      isFirstLogin: true,
      accountStatus: "active",
      serviceQuota: normalizedServiceQuota,
    });
    return res.status(201).json({
      user: user.toJSON(),
      loginIdentifier: credentials.loginIdentifier,
      tempPassword: credentials.defaultPassword,
      deliveryWarning: "",
    });
  }

  const normalizedEmail = String(email || "").trim().toLowerCase();
  if (!normalizedEmail) {
    return res.status(400).json({ message: "Email is required for an Admin account." });
  }
  const emailValidation = await validateEmailAddress(normalizedEmail);
  if (!emailValidation.ok) {
    return res.status(400).json({ message: emailValidation.message });
  }
  const sharedDemoEmail = normalizedEmail === SHARED_DEMO_EMAIL;
  const loginIdentifier = sharedDemoEmail ? buildSharedDemoAdminLoginId(branch) : "";
  if (sharedDemoEmail) {
    const sharedAccountCount = await User.countDocuments({ email: SHARED_DEMO_EMAIL, isDeleted: { $ne: true }, accountStatus: { $ne: "deleted" } });
    if (sharedAccountCount >= MAX_SHARED_DEMO_ACCOUNTS) {
      return res.status(409).json({ message: "The shared demo email has reached its 10-account limit." });
    }
    const existingLogin = await User.findOne({ $or: [{ alias: loginIdentifier }, { username: loginIdentifier }] });
    if (existingLogin) {
      return res.status(409).json({ message: `Login ID ${loginIdentifier} already exists.` });
    }
  } else {
    const existing = await User.findOne({ email: normalizedEmail });
    if (existing) return res.status(409).json({ message: "Email already exists." });
  }

  // Generate temp password
  const tempPassword = crypto.randomBytes(6).toString("base64");
  const passwordHash = await bcrypt.hash(tempPassword, 10);
  const user = await User.create({
    email: normalizedEmail,
    ...(sharedDemoEmail ? { alias: loginIdentifier, username: loginIdentifier, sharedDemoEmailApproved: true } : {}),
    name_first: firstName,
    name_last: lastName,
    name: `${firstName} ${lastName}`.trim(),
    passwordHash,
    role,
    registrationDevice: { platform: "staff_created" },
    assignedBranch: branch,
    activeBranch: branch,
    isFirstLogin: true,
    accountStatus: "active",
  });
  let emailDelivered = false;
  let deliveryWarning = "";
  if (canSendEmail()) {
    try {
      await sendEmail({
        to: user.email,
        subject: "Your Staff Account (AeroPulse)",
        text: `Your staff account has been created.\n\n${sharedDemoEmail ? `Login ID: ${loginIdentifier}\n` : ""}Email: ${user.email}\nTemporary Password: ${tempPassword}\n\nYou must change your password on first login.`,
        html: `<p>Your staff account has been created.</p><p>${sharedDemoEmail ? `<b>Login ID:</b> ${loginIdentifier}<br/>` : ""}<b>Email:</b> ${user.email}<br/><b>Temporary Password:</b> ${tempPassword}</p><p>You must change your password on first login.</p>`,
      });
      emailDelivered = true;
    } catch (error) {
      // The account was successfully created. Return the temporary password once
      // instead of turning a delivery problem into a duplicate-account retry.
      console.error("Unable to deliver staff credentials:", error.message);
      deliveryWarning = "The account was created, but the invitation email could not be delivered. Share the temporary password securely.";
    }
  }
  return res.status(201).json({
    user: user.toJSON(),
    ...(sharedDemoEmail ? { loginIdentifier } : {}),
    tempPassword: emailDelivered ? undefined : tempPassword,
    deliveryWarning,
  });
};

module.exports = { buildTechnicianCredentials, createStaff: withIdentityConflict(createStaff) };
