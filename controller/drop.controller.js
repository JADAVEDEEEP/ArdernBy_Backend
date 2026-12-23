const dropService = require("../services/drop.service");
const audit = require("../services/audit.service");
const { publicMessage } = require("../utils/public-error");
const { describeError } = require("../utils/safe-log");

const fail = (res, error, label) => {
  const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
  if (status >= 500) console.error(`${label}:`, describeError(error));
  return res.status(status).json({
    success: false,
    ...(error.code === "NOT_FOUND" || error.code === "DROP_UNAVAILABLE" ? { code: error.code } : {}),
    message: publicMessage(error, "Something went wrong. Please try again."),
  });
};

const handler = (label, work) => async (req, res) => {
  // Drop data is personal to the member: never stored by a browser or CDN.
  res.setHeader("Cache-Control", "no-store");
  try {
    return await work(req, res);
  } catch (error) {
    return fail(res, error, label);
  }
};

const body = (req) => (req.body && typeof req.body === "object" ? req.body : {});

// ---- members ----
const listDrops = handler("List drops error", async (req, res) => {
  const drops = await dropService.listForMember(req.user.id);
  return res.status(200).json({ success: true, drops });
});

const getDrop = handler("Get drop error", async (req, res) => {
  const product = await dropService.getForMember(req.user.id, req.params.slug);
  return res.status(200).json({ success: true, product });
});

// ---- admin ----
const adminList = handler("Admin list drops error", async (req, res) => {
  const drops = await dropService.adminList();
  return res.status(200).json({ success: true, drops });
});

const adminGet = handler("Admin get drop error", async (req, res) => {
  const drop = await dropService.adminGet(req.params.id);
  return res.status(200).json({ success: true, drop });
});

const adminCreate = handler("Admin create drop error", async (req, res) => {
  const drop = await dropService.adminCreate(body(req), req.files || [], audit.actorFrom(req));
  return res.status(201).json({ success: true, message: "Featured Drop created.", drop });
});

const adminUpdate = handler("Admin update drop error", async (req, res) => {
  const drop = await dropService.adminUpdate(req.params.id, body(req), req.files || [], audit.actorFrom(req));
  return res.status(200).json({ success: true, message: "Featured Drop updated.", drop });
});

const adminSetStatus = handler("Admin drop status error", async (req, res) => {
  const drop = await dropService.adminSetStatus(req.params.id, body(req).status, audit.actorFrom(req));
  return res.status(200).json({ success: true, drop });
});

const adminReorder = handler("Admin reorder drops error", async (req, res) => {
  const drops = await dropService.adminReorder(body(req).ids, audit.actorFrom(req));
  return res.status(200).json({ success: true, drops });
});

const adminDelete = handler("Admin delete drop error", async (req, res) => {
  await dropService.adminDelete(req.params.id, audit.actorFrom(req));
  return res.status(200).json({ success: true, message: "Featured Drop deleted." });
});

module.exports = { listDrops, getDrop, adminList, adminGet, adminCreate, adminUpdate, adminSetStatus, adminReorder, adminDelete };
