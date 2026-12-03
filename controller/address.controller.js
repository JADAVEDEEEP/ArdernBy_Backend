const addressService = require("../services/address.service");
const { publicMessage } = require("../utils/public-error");
const { describeError } = require("../utils/safe-log");

// ==========================================
// GET ALL ADDRESSES
// ==========================================

const getAddresses = async (req, res) => {
  try {
    const userId = req.user.id;

    const addresses = await addressService.getAddresses(userId);

    return res.status(200).json({
      success: true,
      count: addresses.length,
      addresses,
    });
  } catch (error) {
    console.error("Get addresses error:", describeError(error));

    return res.status(500).json({
      success: false,
      message: publicMessage(error),
    });
  }
};

// ==========================================
// GET ADDRESS BY ID
// ==========================================

const getAddressById = async (req, res) => {
  try {
    const userId = req.user.id;
    const { addressId } = req.params;

    const address = await addressService.getAddressById(
      userId,
      addressId
    );

    return res.status(200).json({
      success: true,
      address,
    });
  } catch (error) {
    console.error("Get address error:", describeError(error));

    return res.status(404).json({
      success: false,
      message: publicMessage(error),
    });
  }
};

// Shape check before anything reaches the service: every text field must be a plain string
// of a sane length (objects / arrays / huge strings are refused instead of hitting the DB).
const ADDRESS_LIMITS = { name: 100, phone: 20, pincode: 10, address: 500, city: 100, state: 100, addressType: 30 };

const addressShapeProblem = (body) => {
  for (const [field, max] of Object.entries(ADDRESS_LIMITS)) {
    const value = body?.[field];
    if (value == null) continue;
    if (typeof value !== "string" || value.length > max) return `${field} is invalid.`;
  }
  if (body?.pincode != null && !/^\d{6}$/.test(String(body.pincode).trim())) return "Enter a valid 6-digit pincode.";
  return null;
};

// ==========================================
// CREATE ADDRESS
// ==========================================

const createAddress = async (req, res) => {
  try {
    const userId = req.user.id;

    const shapeProblem = addressShapeProblem(req.body);
    if (shapeProblem) {
      return res.status(400).json({ success: false, message: shapeProblem });
    }

    const {
      name,
      phone,
      pincode,
      address,
      city,
      state,
      addressType,
      isDefault,
      latitude,
      longitude,
    } = req.body;

    if (
      !name ||
      !phone ||
      !pincode ||
      !address ||
      !city ||
      !state
    ) {
      return res.status(400).json({
        success: false,
        message: "All required address fields are required.",
      });
    }

    const newAddress = await addressService.createAddress(
      userId,
      {
        name,
        phone,
        pincode,
        address,
        city,
        state,
        addressType,
        isDefault,
        latitude,
        longitude,
      }
    );

    return res.status(201).json({
      success: true,
      message: "Address added successfully.",
      address: newAddress,
    });
  } catch (error) {
    console.error("Create address error:", describeError(error));

    return res.status(400).json({
      success: false,
      message: publicMessage(error),
    });
  }
};

// ==========================================
// UPDATE ADDRESS
// ==========================================

const updateAddress = async (req, res) => {
  try {
    const shapeProblem = addressShapeProblem(req.body);
    if (shapeProblem) {
      return res.status(400).json({ success: false, message: shapeProblem });
    }

    const userId = req.user.id;
    const { addressId } = req.params;

    const {
      name,
      phone,
      pincode,
      address,
      city,
      state,
      addressType,
      isDefault,
      latitude,
      longitude,
    } = req.body;

    const updatedAddress =
      await addressService.updateAddress(
        userId,
        addressId,
        {
          name,
          phone,
          pincode,
          address,
          city,
          state,
          addressType,
          isDefault,
          latitude,
          longitude,
        }
      );

    return res.status(200).json({
      success: true,
      message: "Address updated successfully.",
      address: updatedAddress,
    });
  } catch (error) {
    console.error("Update address error:", describeError(error));

    return res.status(400).json({
      success: false,
      message: publicMessage(error),
    });
  }
};

// ==========================================
// DELETE ADDRESS
// ==========================================

const deleteAddress = async (req, res) => {
  try {
    const userId = req.user.id;
    const { addressId } = req.params;

    const deletedAddress =
      await addressService.deleteAddress(
        userId,
        addressId
      );

    return res.status(200).json({
      success: true,
      message: "Address deleted successfully.",
      address: deletedAddress,
    });
  } catch (error) {
    console.error("Delete address error:", describeError(error));

    return res.status(404).json({
      success: false,
      message: publicMessage(error),
    });
  }
};

// ==========================================
// SET DEFAULT ADDRESS
// ==========================================

const setDefaultAddress = async (req, res) => {
  try {
    const userId = req.user.id;
    const { addressId } = req.params;

    const address =
      await addressService.setDefaultAddress(
        userId,
        addressId
      );

    return res.status(200).json({
      success: true,
      message: "Default address updated successfully.",
      address,
    });
  } catch (error) {
    console.error(
      "Set default address error:",
      describeError(error)
    );

    return res.status(400).json({
      success: false,
      message: publicMessage(error),
    });
  }
};

// ==========================================
// EXPORTS
// ==========================================

module.exports = {
  getAddresses,
  getAddressById,
  createAddress,
  updateAddress,
  deleteAddress,
  setDefaultAddress,
};