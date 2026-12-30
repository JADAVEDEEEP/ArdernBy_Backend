// Reads the real routers (the code, no requests) to see which addresses need a login, which roles they
// let in and which have a limit on repeated tries.

const { authenticateToken } = require("../../middleware/auth.middleware");

// Same addresses as in app.js.
const MOUNTS = {
  "/api/products": "product.routes", "/api/auth": "auth.route", "/api/users": "user.routes", "/api/categories": "category.routes", "/api/cart": "cart.routes",
  "/api/coupons": "coupon.routes", "/api/wishlist": "wishlist.routes", "/api/subscriptions": "subscription.routes", "/api/membership": "membership.routes",
  "/api/addresses": "address.routes", "/api/orders": "order.routes", "/api/delivery": "delivery.routes", "/api/payments": "payment.routes", "/api/superadmin": "superadmin.routes",
  "/api/admin": "admin.routes", "/api/returns": "return.routes", "/api/banners": "banner.routes", "/api/drops": "drop.routes", "/api/support": "support.routes", "/api/newsletter": "newsletter.routes",
};

// What only staff may do, decided from the address itself and never from the lock that is on it.
const isAdmin = (method, path) =>
  /^\/api\/(admin|superadmin)(\/|$)/.test(path) || /\/admin(\/|$)/.test(path) || path === "/api/products/test-role" || path.endsWith("/activate") ||
  (method !== "GET" && /^\/api\/(products|categories|banners|drops)(\/|$)/.test(path) && !/\/reviews(\/|$)/.test(path)) ||
  (/^\/api\/coupons(\/|$)/.test(path) && !/\/(validate|available)$/.test(path));

const listRoutes = () => {
  const out = [];
  for (const [prefix, file] of Object.entries(MOUNTS)) {
    const before = []; // router.use(...) that every later route passes
    for (const layer of require(`../../routes/${file}`).stack) {
      if (!layer.route) {
        before.push(layer.handle);
        continue;
      }
      const path = `${prefix}${layer.route.path === "/" ? "" : layer.route.path}`;
      for (const method of new Set(layer.route.stack.map((l) => String(l.method).toUpperCase()))) {
        const chain = [...before, ...layer.route.stack.map((l) => l.handle)];
        const locks = chain.filter((h) => h.roles).map((h) => h.roles);
        out.push({ method, path, admin: isAdmin(method, path), login: chain.includes(authenticateToken), roles: locks.length ? locks.reduce((a, b) => a.filter((r) => b.includes(r))) : null, limited: chain.some((h) => h.isRateLimit) });
      }
    }
  }
  return out;
};

const unlockedAdminRoutes = (routes) => routes.filter((r) => r.admin && (!r.login || !r.roles || r.roles.includes("customer"))).map((r) => `${r.method} ${r.path}`);

// Everything where guessing or flooding would pay off.
const NEED_LIMIT = ["POST /api/auth", "POST /api/auth/verify-otp", "POST /api/auth/forgot-password", "POST /api/auth/reset-password", "POST /api/auth/resend-otp", "POST /api/coupons/validate", "POST /api/orders", "POST /api/payments/razorpay/order", "POST /api/support"];
const withoutLimit = (routes) => NEED_LIMIT.filter((name) => !routes.some((r) => `${r.method} ${r.path}` === name && r.limited));

module.exports = { listRoutes, unlockedAdminRoutes, withoutLimit };
