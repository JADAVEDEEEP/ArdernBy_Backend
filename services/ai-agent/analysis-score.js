// The scores of "Puri website ka analysis karo". Every check, its weight and its severity are fixed
// here; site-analysis.js only says how each check went. Nothing else can move a score.
//
//   area score    = 100 x (points earned / points of the checks that RAN)
//   overall score = the area scores, weighted by AREAS, over the areas that have a score
//
// A check that could not run is listed as "Not checked" and earns or costs nothing.

const AREAS = { security: 35, speed: 20, shop: 25, seo: 20 };
const SEVERITY = ["Critical", "High", "Medium", "Low"];

const C = (id, area, weight, severity, title, problem, why, how) => ({ id, area, weight, severity, title, problem, why, how });
const CHECKS = [
  C("https", "security", 12, "High", "HTTPS everywhere", "Site opens without HTTPS", "Anyone on the same network can read or change what a customer sees.", "Turn on the HTTP to HTTPS redirect at the hosting of the site."),
  C("headers", "security", 8, "Medium", "Security headers", "Security headers are missing", "Browsers use them to block fake frames and wrongly read files.", "Add the missing headers in next.config.js or in the API's security middleware."),
  C("csp", "security", 8, "Medium", "Content Security Policy", "No Content Security Policy", "Without it a harmful script that gets into a page can run freely.", "Send a Content-Security-Policy header from the site and the API."),
  C("cookies", "security", 8, "High", "Login cookies are protected", "Login cookies are not fully protected", "A login could be stolen by a script or over plain HTTP.", "Set NODE_ENV=production on Render and COOKIE_SAMESITE to lax or strict."),
  C("cors", "security", 8, "High", "Other websites cannot use the API", "Any website can call the API", "Another website could read shop data from a visitor's browser.", "Set CORS_ORIGINS on Render to the addresses of the shop only."),
  C("admin_locked", "security", 16, "Critical", "Admin is locked without login", "An admin address is open", "Strangers could read orders or change the shop.", "Add the login and role checks to the address named here before anything else."),
  C("customer_locked", "security", 10, "Critical", "Admin is locked for customers", "A customer login can open an admin address", "Any customer could read orders or change the shop.", "Add the admin role check to the address named here before anything else."),
  C("rate_limits", "security", 8, "High", "Limits on repeated tries", "Some forms have no limit on repeated tries", "Passwords, codes and coupons could be guessed at full speed.", "Add a rateLimit to the addresses named here."),
  C("error_leaks", "security", 6, "Medium", "Errors show no internals", "An error shows internal details", "File names and versions help an attacker.", "Set NODE_ENV=production and answer errors with a plain message."),
  C("secrets", "security", 10, "Critical", "Required secrets are set", "A required secret is missing or weak", "Logins, payments or emails can fail, or a login can be forged.", "Add the settings named here on Render. Never put them in the code."),
  C("staff_2fa", "security", 8, "High", "Admins need a second step to sign in", "An admin can sign in without a second step", "One stolen account is enough to take over the shop.", "Move these admins to email and password sign-in, which also asks for an emailed code."),
  C("payment_mode", "security", 4, "Medium", "Razorpay is in live mode", "Razorpay is not in live mode", "Customers cannot really pay online.", "When you launch, finish Razorpay KYC and switch to live keys on Render."),
  C("npm_audit", "security", 8, "High", "No known holes in packages", "Packages have known security holes", "Known holes are the first thing attackers try.", "Update the packages with npm audit fix, test, then deploy."),

  C("page_time", "speed", 30, "High", "Pages open quickly", "Pages are slow or do not open", "Customers leave when a page takes long.", "Look at the pages named here first: smaller pages and cached data help most."),
  C("api_time", "speed", 25, "Medium", "API answers quickly", "The API is slow", "Every page waits for it.", "Check the Render plan and the distance between the server and the database."),
  C("page_weight", "speed", 25, "Medium", "Home page is light", "Home page is heavy", "It opens slowly on mobile data.", "Load big scripts only where they are needed and send less data in the page."),
  C("big_images", "speed", 20, "Medium", "Home page photos are small files", "Some home page photos are too big", "Photos are most of the wait on a phone.", "Save them as WebP or AVIF, under 500 KB."),

  C("photos", "shop", 20, "High", "Every product has a photo", "Products without a photo", "Almost nobody buys what they cannot see.", "Add photos on the Products page."),
  C("descriptions", "shop", 15, "Medium", "Every product has a description", "Products without a description", "Customers and Google need it.", "Say \"fix karo\" and speak the description."),
  C("stock", "shop", 15, "Medium", "Every product has stock", "Products with no stock", "Customers open them and cannot buy.", "Add stock, or take the product off the shop."),
  C("price_mrp", "shop", 20, "High", "No price is above MRP", "Price is above MRP", "Selling above MRP is not allowed and looks wrong.", "Raise the MRP or lower the price."),
  C("coupons", "shop", 10, "Low", "No expired coupon is on", "Expired coupons are still on", "They clutter the list and confuse customers.", "Turn them off."),
  C("categories", "shop", 5, "Low", "No category is empty", "Empty categories", "Customers reach a page with nothing on it.", "Add products to them, or delete the category."),
  C("broken_images", "shop", 10, "High", "All product photos open", "Some product photos do not open", "Customers see an empty box.", "Upload these photos again on the Products page."),
  C("broken_links", "shop", 5, "Medium", "All links open", "Some links do not open", "Customers reach an error page.", "Correct the links named here."),

  C("titles", "seo", 25, "Medium", "Pages have their own title", "Page titles are missing or repeated", "Google shows the title in its results.", "Give every page its own title."),
  C("page_descriptions", "seo", 20, "Low", "Pages have a description", "Page descriptions are missing", "Google often shows it under the title.", "Add a meta description to the pages named here."),
  C("sitemap", "seo", 20, "Medium", "Sitemap lists the products", "Sitemap is missing or incomplete", "Google finds new products through it.", "Check /sitemap.xml and that the API was reachable when it was made."),
  C("robots", "seo", 15, "High", "Google may read the shop", "robots.txt is missing or blocks Google", "A blocked shop does not appear in search.", "Allow / in robots.txt on the live site."),
  C("structured", "seo", 20, "Low", "Products have structured data", "Product structured data is missing", "Google uses it to show price and stock in results.", "Add Product JSON-LD to the product page."),
];
const BY_ID = new Map(CHECKS.map((c) => [c.id, c]));

const share = (r) => (r.status === "pass" ? 1 : Math.min(1, Math.max(0, Number(r.value) || 0)));
const ratio = (points, total) => (total ? Math.round((100 * points) / total) : null);

/** results: { [check id]: { status: "pass" | "fail" | "unchecked", value?, detail?, fixes?, open? } } */
const buildReport = (results) => {
  const ran = CHECKS.filter((c) => ["pass", "fail"].includes(results[c.id]?.status));
  const scores = {};
  for (const area of Object.keys(AREAS)) {
    const mine = ran.filter((c) => c.area === area);
    scores[area] = ratio(mine.reduce((n, c) => n + c.weight * share(results[c.id]), 0), mine.reduce((n, c) => n + c.weight, 0));
  }
  const scored = Object.keys(AREAS).filter((a) => scores[a] !== null);
  scores.overall = scored.length ? Math.round(scored.reduce((n, a) => n + scores[a] * AREAS[a], 0) / scored.reduce((n, a) => n + AREAS[a], 0)) : null;
  const problems = ran
    .filter((c) => results[c.id].status === "fail")
    .sort((a, b) => SEVERITY.indexOf(a.severity) - SEVERITY.indexOf(b.severity) || b.weight - a.weight)
    .map((c) => ({ id: c.id, area: c.area, severity: c.severity, title: c.problem, detail: results[c.id].detail || "", why: c.why, how: c.how, fixes: results[c.id].fixes || [], open: results[c.id].open || null }));
  return {
    scores, problems,
    checks: { ran: ran.length, total: CHECKS.length, passed: ran.length - problems.length },
    areas: Object.fromEntries(Object.keys(AREAS).map((a) => [a, { ran: ran.filter((c) => c.area === a).length, total: CHECKS.filter((c) => c.area === a).length }])),
    notChecked: CHECKS.filter((c) => !ran.includes(c)).map((c) => ({ id: c.id, area: c.area, title: c.title, detail: results[c.id]?.detail || "The check gave no answer" })),
  };
};

/** Only what a later comparison needs. No names, no details: this is what is kept in the database. */
const slim = (r) => ({ scores: r.scores, checks: { ran: r.checks.ran, total: r.checks.total }, problems: r.problems.map((p) => p.id), notChecked: r.notChecked.map((c) => c.id), pendingTotal: r.pendingTotal ?? null });

const idsOf = (rows) => rows.map((p) => (typeof p === "string" ? p : p.id));
const named = (ids) => ids.map((id) => ({ id, title: BY_ID.get(id)?.problem || id, severity: BY_ID.get(id)?.severity || "Low" }));
/** Works on full and slim reports. A problem counts as solved only if its check ran again and passed. */
const compareReports = (now, before) => {
  const [a, b] = [idsOf(now.problems), idsOf(before.problems)];
  const unseen = idsOf(now.notChecked);
  const unseenBefore = idsOf(before.notChecked);
  return {
    scores: Object.fromEntries([...Object.keys(AREAS), "overall"].map((k) => [k, { from: before.scores[k] ?? null, to: now.scores[k] ?? null }])),
    fixed: named(b.filter((id) => !a.includes(id) && !unseen.includes(id))),
    added: named(a.filter((id) => !b.includes(id) && !unseenBefore.includes(id))),
  };
};

module.exports = { AREAS, CHECKS, BY_ID, SEVERITY, buildReport, compareReports, slim };
