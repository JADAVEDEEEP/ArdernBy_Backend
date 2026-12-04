const addressService = require("../services/address.service");
const { publicMessage } = require("../utils/public-error");
const { describeError } = require("../utils/safe-log");
const { validateAddress, firstError, clean } = require("../utils/address-validation");
const { checkPincodeState } = require("../services/pincode.service");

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

// Everything is validated and normalised here, on the server, before anything reaches the service
// (names, a real 10-digit Indian mobile, 6-digit pincode, lengths, control characters, and the
// pincode against the state when the lookup is available; a lookup outage never blocks the customer).
const ADDRESS_TYPES = ["Home", "Work", "Other"];

const prepareAddress = async (body) => {
  const { value, errors } = validateAddress(body);
  const problem = firstError(errors);
  if (problem) return { problem };

  const rawType = typeof body?.addressType === "string" ? clean(body.addressType) : "Home";
  const addressType = ADDRESS_TYPES.find((t) => t.toLowerCase() === rawType.toLowerCase()) || "Other";

  const check = await checkPincodeState(value);
  if (check.checked && !check.ok) return { problem: check.message };

  return { value: { ...value, addressType } };
};

// ==========================================
// CREATE ADDRESS
// ==========================================

const createAddress = async (req, res) => {
  try {
    const userId = req.user.id;

    const prepared = await prepareAddress(req.body);
    if (prepared.problem) {
      return res.status(400).json({ success: false, message: prepared.problem });
    }

    const { name, phone, pincode, address, city, state, addressType } = prepared.value;
    const { isDefault, latitude, longitude } = req.body;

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
    const prepared = await prepareAddress(req.body);
    if (prepared.problem) {
      return res.status(400).json({ success: false, message: prepared.problem });
    }

    const userId = req.user.id;
    const { addressId } = req.params;

    const { name, phone, pincode, address, city, state, addressType } = prepared.value;
    const { isDefault, latitude, longitude } = req.body;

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