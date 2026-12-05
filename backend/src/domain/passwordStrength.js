const zxcvbn = require("zxcvbn");

const PASSWORD_MIN_LENGTH = 8;
const PASSWORD_MAX_BYTES = 72;
const PASSWORD_INPUT_MAX_LENGTH = 128;
const MIN_PASSWORD_GUESSES = 100_000_000;
const PASSWORD_HINT = "Use at least 8 characters with an uppercase letter, a lowercase letter, a number, and a symbol. Do not use spaces.";
const CHARACTER_RULES = [
  [/\p{Lu}/u, "Add an uppercase letter (A–Z)."],
  [/\p{Ll}/u, "Add a lowercase letter (a–z)."],
  [/\p{Nd}/u, "Add a number (0–9)."],
  [/[\p{P}\p{S}]/u, "Add a symbol such as !, @, or #."],
];
const PASSWORD_IDENTITY_ERROR = "Choose a password unrelated to your username, name, email, or Cold Air.";
const PASSWORD_COMMON_ERROR = "This password is common or easy to guess. Try several unrelated words or a generated password.";
const SERVICE_NAMES = ["cold air", "coldair", "coldairact", "aeropulse"];
const COMMON_PHRASES = new Set(["correcthorsebatterystaple", "password", "passwordpassword", "password123password123", "letmein", "qwerty", "iloveyou"]);
const EMOJI_OR_SEQUENCE = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}\uFE0F\u200D\u20E3]/u;

const normalizeIdentity = (value) => value.normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
const withoutEdgeDigits = (value) => value.replace(/^\p{N}+|\p{N}+$/gu, "");

function getPasswordIdentity(account) {
  const first = account?.name_first || account?.firstName;
  const last = account?.name_last || account?.lastName;
  return [account?.alias, account?.username, account?.email, account?.name, first, last, [first, last].filter(Boolean).join(" ")];
}

function utf8Length(value) {
  let bytes = 0;
  for (const char of value) {
    const code = char.codePointAt(0);
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

function containsNoncharacter(value) {
  for (const character of value) {
    const point = character.codePointAt(0);
    if ((point >= 0xfdd0 && point <= 0xfdef) || (point & 0xffff) >= 0xfffe || (point >= 0xd800 && point <= 0xdfff)) return true;
  }
  return false;
}

function sanitizePasswordInput(value = "", previousValue = "") {
  const candidate = String(value ?? "");
  if (/\s/u.test(candidate) || EMOJI_OR_SEQUENCE.test(candidate) || containsNoncharacter(candidate) || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(candidate)) {
    return String(previousValue ?? "");
  }
  return candidate;
}

function weakAdvice(sequence) {
  if (sequence.some(({ pattern }) => pattern === "repeat")) return "Avoid repeated characters or words. Try several unrelated words.";
  if (sequence.some(({ pattern }) => pattern === "spatial" || pattern === "sequence" || pattern === "date")) {
    return "Avoid dates, sequences, and keyboard patterns. Try several unrelated words.";
  }
  return PASSWORD_COMMON_ERROR;
}

function assessPassword(value, identity = []) {
  const rejected = (error, score = 0, label = "Weak") => ({ score, label, error });
  if (typeof value !== "string" || !value) return rejected("Password is required.");
  if (value.length > PASSWORD_INPUT_MAX_LENGTH || utf8Length(value) > PASSWORD_MAX_BYTES) {
    return rejected("Password exceeds 72 bytes. Shorten it or use fewer accented letters and emoji.");
  }
  if (/\s/u.test(value)) return rejected("Passwords cannot contain spaces, tabs, or line breaks.");
  if (EMOJI_OR_SEQUENCE.test(value)) return rejected("Emojis are not allowed in passwords. Use a regular symbol such as !, @, or #.");
  if (containsNoncharacter(value) || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)) return rejected("Remove unsupported or invisible characters from your password.");

  const identifiers = [...identity, ...SERVICE_NAMES].filter((part) => typeof part === "string" && part.trim())
    .map((part) => part.split("@")[0].trim());
  const normalizedTerms = [...new Set(identifiers.map(normalizeIdentity).filter((part) => part.length >= 3))];
  const normalized = normalizeIdentity(value);
  const base = withoutEdgeDigits(normalized);
  if (normalizedTerms.includes(normalized) || normalizedTerms.includes(base)) return rejected(PASSWORD_IDENTITY_ERROR);
  if (COMMON_PHRASES.has(normalized) || COMMON_PHRASES.has(base)) return rejected(PASSWORD_COMMON_ERROR);
  if ([...value].length < PASSWORD_MIN_LENGTH) return rejected("Password must be at least 8 characters.");
  const missingRule = CHARACTER_RULES.find(([pattern]) => !pattern.test(value));
  if (missingRule) return rejected(missingRule[1]);

  const result = zxcvbn(value, [...normalizedTerms, ...identifiers]);
  const predictableChain = result.sequence.some(({ pattern }) => ["repeat", "spatial", "sequence", "date"].includes(pattern))
    && result.sequence.every(({ pattern, dictionary_name, token }) => ["repeat", "spatial", "sequence", "date"].includes(pattern)
      || dictionary_name === "passwords"
      || (pattern === "bruteforce" && token.length <= 2));
  if (result.guesses < MIN_PASSWORD_GUESSES || predictableChain) {
    const personalMatch = result.sequence.some(({ dictionary_name }) => dictionary_name === "user_inputs");
    return rejected(personalMatch ? PASSWORD_IDENTITY_ERROR : weakAdvice(result.sequence), Math.min(result.score, 2), result.score >= 2 ? "Moderate" : "Weak");
  }
  // An unpredictable eight-character password can reach the guess threshold
  // before crossing zxcvbn's padded score-3 boundary.
  return { score: Math.max(3, result.score), label: result.score === 4 ? "Excellent" : "Strong", error: "" };
}

const validateAccountPassword = (value, identity) => assessPassword(value, identity).error;

module.exports = {
  PASSWORD_INPUT_MAX_LENGTH,
  PASSWORD_HINT,
  assessPassword,
  getPasswordIdentity,
  sanitizePasswordInput,
  validateAccountPassword,
};
