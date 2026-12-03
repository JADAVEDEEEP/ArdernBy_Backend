const userService = require("../services/user.service");
const { publicMessage } = require("../utils/public-error");
const { describeError } = require("../utils/safe-log");

// ==========================================
// GET CURRENT USER
// ==========================================

const getMe = async (req, res) => {
  try {
    const user = await userService.getUserById(req.user.id);

    return res.status(200).json({
      success: true,
      user,
    });
  } catch (error) {
    console.error("Get user error:", describeError(error));

    return res.status(404).json({
      success: false,
      message: publicMessage(error),
    });
  }
};

// ==========================================
// UPDATE PROFILE
// ==========================================

const updateProfile = async (req, res) => {
  try {
    const {
      fullName,
      phone,
      gender,
    } = req.body;

    const text = (value, max) =>
      value == null || (typeof value === "string" && value.length <= max);

    if (
      !text(fullName, 120) ||
      !text(phone, 20) ||
      !text(gender, 30) ||
      (typeof phone === "string" && phone && !/^[0-9+()\-\s]{7,20}$/.test(phone.trim()))
    ) {
      return res.status(400).json({
        success: false,
        message: "Please check your name, phone number and gender.",
      });
    }

    const user = await userService.updateUserProfile({
      userId: req.user.id,
      fullName,
      phone,
      gender,
    });

    return res.status(200).json({
      success: true,
      message: "Profile updated successfully.",
      user,
    });
  } catch (error) {
    console.error("Update profile error:", describeError(error));

    return res.status(400).json({
      success: false,
      message: publicMessage(error),
    });
  }
};
// ==========================================
// CHANGE PASSWORD
// ==========================================

const changePassword = async (req, res) => {
  try {
    const {
      currentPassword,
      newPassword,
    } = req.body;

    if (!currentPassword || !newPassword) {
      return res.status(400).json({
        success: false,
        message:
          "Current password and new password are required.",
      });
    }

    if (
      typeof currentPassword !== "string" ||
      typeof newPassword !== "string" ||
      currentPassword.length > 128 ||
      newPassword.length > 128
    ) {
      return res.status(400).json({
        success: false,
        message: "Please check your passwords and try again.",
      });
    }

    await userService.changePassword({
      userId: req.user.id,
      currentPassword,
      newPassword,
    });

    return res.status(200).json({
      success: true,
      message: "Password changed successfully.",
    });
  } catch (error) {
    console.error(
      "Change password error:",
      describeError(error)
    );

    return res.status(400).json({
      success: false,
      message: publicMessage(error),
    });
  }
};


// ==========================================
// DELETE ACCOUNT
// ==========================================
const deleteAccount = async (req, res) => {
  try {
    const { password } = req.body || {};

    if (password != null && (typeof password !== "string" || password.length > 128)) {
      return res.status(400).json({
        success: false,
        message: "Please check your password and try again.",
      });
    }

    await userService.deleteAccount({
      userId: req.user.id,
      password,
    });

    return res.status(200).json({
      success: true,
      message: "Account deleted successfully.",
    });
  } catch (error) {
    console.error("Delete account error:", describeError(error));

    return res.status(400).json({
      success: false,
      message: publicMessage(error),
    });
  }
};

module.exports = {
  getMe,
  updateProfile,
   changePassword,
  deleteAccount,
};