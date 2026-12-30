const authorizeRoles = (...allowedRoles) => {
  const check = (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({
        success: false,
        message: "Authentication required.",
      });
    }

    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: "You do not have permission to access this resource.",
      });
    }

    next();
  };
  check.roles = allowedRoles; // read by services/ai-agent/route-guard.js
  return check;
};

module.exports = {
  authorizeRoles,
};