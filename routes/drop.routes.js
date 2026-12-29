const express = require("express");
const c = require("../controller/drop.controller");
const { rateLimit, perUser } = require("../middleware/security.middleware");

// Featured Drops, public: guests, customers and members read the same live drops. Mounted at
// /api/drops, NOT under /api/products (that path is answered from a shared in-memory cache).
const dropRouter = express.Router();

const readLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  keyFn: perUser,
  message: "Too many requests. Please wait a moment and try again.",
});

dropRouter.use(readLimiter);
dropRouter.get("/", c.listDrops);
dropRouter.get("/:slug", c.getDrop);

module.exports = dropRouter;
