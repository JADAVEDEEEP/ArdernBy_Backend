// Short-lived memory of "this token's account checked out" so each click doesn't re-query the
// database. Anything that changes an account's standing clears it, so those changes are instant.
const AUTH_CACHE_MS = 5000;
const authCache = new Map();

const clearAuthCache = () => authCache.clear();

module.exports = { AUTH_CACHE_MS, authCache, clearAuthCache };
