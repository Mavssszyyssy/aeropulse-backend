const zxcvbn = require("zxcvbn");

const MIN_REGISTRATION_PASSWORD_SCORE = 65;

const calculatePasswordStrength = (password = "") => {
  if (!password) return 0;
  const result = zxcvbn(String(password));
  const rawScore = Math.floor(Number(result.guesses_log10 || 0) * 10);
  return Math.min(100, Math.max(0, rawScore));
};

const passwordStrengthLabel = (score = 0) => {
  const normalized = Math.min(100, Math.max(0, Number(score) || 0));
  if (normalized < 40) return "Weak";
  if (normalized < MIN_REGISTRATION_PASSWORD_SCORE) return "Moderate";
  if (normalized < 100) return "Strong";
  return "Excellent";
};


const lengthError = (value) => {
  if (typeof value !== "string" || !value) return "Password is required.";
  if (value.length < 8) return "Password must be at least 8 characters.";
  if (value.length > 25) return "Password must not exceed 25 characters.";
  return "";
};

const missingCharacters = (value) => [
  [/[A-Z]/.test(value), "an uppercase letter"],
  [/[a-z]/.test(value), "a lowercase letter"],
  [/\d/.test(value), "a number"],
  [/[!-/:-@\x5b-\x60{-~]/.test(value), "a symbol such as !, @, or #"],
].filter(([met]) => !met).map(([, label]) => label);

const weakPasswordAdvice = (value) => {
  const missing = missingCharacters(value);
  const advice = "Choose a longer, less predictable password. Avoid common words, dates, and keyboard patterns.";
  return missing.length ? advice + " Try adding " + missing.join(", ") + "." : advice;
};

const validateRegistrationPassword = (value) => lengthError(value)
  || (calculatePasswordStrength(value) < MIN_REGISTRATION_PASSWORD_SCORE ? weakPasswordAdvice(value) : "");

const validateAccountPassword = (value) => {
  const invalidLength = lengthError(value);
  if (invalidLength) return invalidLength;
  const missing = missingCharacters(value);
  const advice = missing.length ? ["Add " + missing.join(", ") + "."] : [];
  if (/[\s\u0000-\u001f\u007f]/.test(value)) advice.push("Remove spaces and control characters.");
  return advice.length ? "Password: " + advice.join(" ") : "";
};

module.exports = {
  validateRegistrationPassword,
  validateAccountPassword,
  MIN_REGISTRATION_PASSWORD_SCORE,
  calculatePasswordStrength,
  passwordStrengthLabel,
};
