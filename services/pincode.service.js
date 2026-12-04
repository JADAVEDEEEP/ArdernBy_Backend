// Pincode lookup (India Post public API). Used only to catch an obviously wrong pincode/state pair.
// It must NEVER block an order because the lookup is down: any failure returns { checked: false }.

const ENDPOINT = process.env.PINCODE_API_URL || "https://api.postalpincode.in/pincode/";
const TIMEOUT_MS = Number(process.env.PINCODE_TIMEOUT_MS) || 2500;
const TTL_MS = 24 * 60 * 60 * 1000;
const cache = new Map(); // pincode -> { at, states: Set<string> }

const norm = (value) => String(value || "").toLowerCase().replace(/[^a-z]/g, "");

// Common alternative spellings so a correct customer is not rejected.
const ALIASES = { odisha: "orissa", orissa: "odisha", uttarakhand: "uttaranchal", puducherry: "pondicherry" };

const sameState = (a, b) => norm(a) === norm(b) || ALIASES[norm(a)] === norm(b) || ALIASES[norm(b)] === norm(a);

const lookup = async (pincode, fetchImpl = globalThis.fetch) => {
  const cached = cache.get(pincode);
  if (cached && Date.now() - cached.at < TTL_MS) return cached.states;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetchImpl(`${ENDPOINT}${encodeURIComponent(pincode)}`, { signal: controller.signal });
    if (!response.ok) return null;
    const data = await response.json();
    const entry = Array.isArray(data) ? data[0] : null;
    if (!entry || entry.Status !== "Success" || !Array.isArray(entry.PostOffice)) return new Set(); // unknown pincode
    const states = new Set(entry.PostOffice.map((p) => p.State).filter(Boolean));
    cache.set(pincode, { at: Date.now(), states });
    return states;
  } catch (_error) {
    return null; // outage / timeout: degrade gracefully
  } finally {
    clearTimeout(timer);
  }
};

// -> { checked: boolean, ok: boolean, message?: string }
const checkPincodeState = async ({ pincode, state }, fetchImpl) => {
  const states = await lookup(pincode, fetchImpl);
  if (states === null) return { checked: false, ok: true }; // lookup unavailable: do not block
  if (states.size === 0) return { checked: true, ok: false, message: "We could not find this pincode. Please check it." };
  if ([...states].some((s) => sameState(s, state))) return { checked: true, ok: true };
  return { checked: true, ok: false, message: `This pincode belongs to ${[...states][0]}, not ${state}. Please check the pincode and state.` };
};

const clearCache = () => cache.clear();

module.exports = { checkPincodeState, clearCache };
