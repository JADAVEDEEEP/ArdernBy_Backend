const express = require("express");
const { estimate } = require("../utils/delivery-estimate");

const deliveryRouter = express.Router();

// Public: the same window for every pincode until a courier API exists. The pincode is only validated
// (and echoed back), so a typo is caught early; it never reaches a database or a log line.
deliveryRouter.get("/estimate", (req, res) => {
  const pincode = String(req.query.pincode || "");
  if (pincode && !/^[1-9]\d{5}$/.test(pincode)) {
    return res.status(400).json({ success: false, message: "Enter a valid 6-digit pincode." });
  }
  res.setHeader("Cache-Control", "public, max-age=300");
  return res.json({ success: true, pincode: pincode || null, ...estimate() });
});

module.exports = deliveryRouter;
