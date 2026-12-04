// Server-side address rules, used by the address API and by order creation.
// Pure functions: no I/O, so they are unit tested and cannot be skipped by a hand-made request.

const LIMITS = { name: 100, address: 300, city: 80, state: 80 };

// Control characters and angle brackets never belong in a postal address (they only show up in injection
// attempts); runs of spaces are collapsed. Nothing here HTML-encodes: output encoding is the renderer's job.
const clean = (value) =>
  String(value ?? "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F<>]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

// +91 98765-43210, 098765 43210, 9876543210 -> "9876543210" (or null when it is not an Indian mobile).
const normalizeIndianMobile = (value) => {
  let digits = String(value ?? "").replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  return /^[6-9]\d{9}$/.test(digits) ? digits : null;
};

const NAME_RE = /^[\p{L}][\p{L}\p{M} .'’-]*$/u;
const PLACE_RE = /^[\p{L}\p{M}][\p{L}\p{M}\p{N} .,'’()&/-]*$/u;

// Returns { value, errors } where errors is { field: message }. `value` is the cleaned, normalised address.
const validateAddress = (input) => {
  const errors = {};
  const src = input && typeof input === "object" && !Array.isArray(input) ? input : {};

  for (const field of ["name", "phone", "pincode", "address", "city", "state"]) {
    if (src[field] != null && typeof src[field] !== "string" && typeof src[field] !== "number") {
      errors[field] = `${field} is invalid.`;
    }
  }
  if (Object.keys(errors).length) return { value: null, errors };

  const value = {
    name: clean(src.name),
    phone: normalizeIndianMobile(src.phone),
    pincode: clean(src.pincode),
    address: clean(src.address),
    city: clean(src.city),
    state: clean(src.state),
  };

  if (value.name.length < 2 || value.name.length > LIMITS.name || !NAME_RE.test(value.name)) {
    errors.name = "Enter the recipient's full name (letters only, 2-100 characters).";
  }
  if (!value.phone) errors.phone = "Enter a valid 10-digit Indian mobile number.";
  if (!/^[1-9]\d{5}$/.test(value.pincode)) errors.pincode = "Enter a valid 6-digit pincode.";
  if (value.address.length < 6 || value.address.length > LIMITS.address) {
    errors.address = "Enter your house no., street and area (6-300 characters).";
  }
  if (value.city.length < 2 || value.city.length > LIMITS.city || !PLACE_RE.test(value.city)) {
    errors.city = "Enter a valid city.";
  }
  if (value.state.length < 2 || value.state.length > LIMITS.state || !PLACE_RE.test(value.state)) {
    errors.state = "Enter a valid state.";
  }

  return { value, errors };
};

const firstError = (errors) => Object.values(errors)[0] || null;

// A stable key for "is this the same address": used to refuse near-duplicate saves.
const addressFingerprint = ({ name, phone, pincode, address }) =>
  [name, phone, pincode, address].map((v) => clean(v).toLowerCase().replace(/[^\p{L}\p{N}]/gu, "")).join("|");

module.exports = { LIMITS, clean, normalizeIndianMobile, validateAddress, firstError, addressFingerprint };
