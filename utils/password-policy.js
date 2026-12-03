// Server-side password rules. Length alone is not enough: "12345678" is 8 characters.
//
// bcrypt only reads the first 72 BYTES of a password, so anything longer would be
// silently truncated (two different long passwords could then match). Refuse it instead.

const MIN_LENGTH = 8;
const MAX_BYTES = 72;

// Tiny deny-list of the passwords attackers try first. Not a substitute for length.
const COMMON = new Set([
  "password", "password1", "password12", "password123", "passw0rd", "p@ssw0rd", "p@ssword",
  "12345678", "123456789", "1234567890", "11111111", "00000000", "87654321", "123123123",
  "qwertyui", "qwerty123", "qwertyuiop", "1q2w3e4r", "1q2w3e4r5t", "iloveyou", "welcome1",
  "welcome123", "abc12345", "abcd1234", "admin123", "admin1234", "letmein1", "monkey123",
  "dragon123", "football1", "baseball1", "sunshine1", "princess1", "kovenik123", "ardenby123",
  "india123", "india@123", "test1234", "changeme", "changeme1", "pass1234", "default123",
]);

/**
 * @returns {string|null} a user-facing reason, or null when the password is acceptable.
 */
const passwordProblem = (password, { email = "" } = {}) => {
  if (typeof password !== "string") return "Password is invalid.";
  if (password.length < MIN_LENGTH) return `Password must be at least ${MIN_LENGTH} characters.`;
  if (Buffer.byteLength(password, "utf8") > MAX_BYTES) {
    return `Password is too long (maximum ${MAX_BYTES} bytes).`;
  }
  if (/^(.)\1+$/.test(password)) return "Choose a password that is not one repeated character.";
  const lowered = password.toLowerCase();
  if (COMMON.has(lowered)) return "That password is too common. Please choose a different one.";
  const local = String(email || "").split("@")[0].toLowerCase();
  if (local.length >= 4 && lowered === local) return "Password must not be your email address.";
  if (String(email || "").toLowerCase() === lowered) return "Password must not be your email address.";
  return null;
};

module.exports = { passwordProblem, MIN_LENGTH, MAX_BYTES };
