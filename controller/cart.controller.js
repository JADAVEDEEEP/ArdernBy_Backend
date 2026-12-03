const cartService = require("../services/cart.service");
const membershipService = require("../services/membership.service");
const { publicMessage } = require("../utils/public-error");
const { describeError } = require("../utils/safe-log");

// GET CART
const getCart = async (req, res) => {
  try {
    const userId = req.user.id;

    const result = await cartService.getCart(userId);

    // Member prices / totals (null for guests and non-members; never blocks the cart).
    const memberPricing = await membershipService.priceCart(
      userId,
      result.items,
      result.cart?.coupon_code
    );

    return res.status(200).json({
      success: true,
      ...result,
      memberPricing,
    });
  } catch (error) {
    console.error("Get cart error:", describeError(error));

    return res.status(500).json({
      success: false,
      message: "Failed to fetch cart.",
    });
  }
};

// GUEST STOCK CHECK (variant-level, no cart required)
const checkStock = async (req, res) => {
  try {
    const results = await cartService.checkVariantStock(
      req.body?.items
    );

    return res.status(200).json({
      success: true,
      ok: results.every((entry) => entry.ok),
      items: results,
    });
  } catch (error) {
    console.error("Stock check error:", describeError(error));

    return res.status(400).json({
      success: false,
      message: publicMessage(error),
    });
  }
};

// CREATE CART
const createCart = async (req, res) => {
  try {
    const userId = req.user.id;

    const cart = await cartService.createCart(userId);

    return res.status(201).json({
      success: true,
      message: "Cart created successfully.",
      cart,
    });
  } catch (error) {
    console.error("Create cart error:", describeError(error));

    return res.status(400).json({
      success: false,
      message: publicMessage(error),
    });
  }
};

// ADD ITEM TO CART
const addCartItem = async (req, res) => {
  try {
    const userId = req.user.id;

    const cart = await cartService.addCartItem(
      userId,
      req.body
    );

    return res.status(200).json({
      success: true,
      message: "Item added to cart successfully.",
      ...cart,
    });
  } catch (error) {
    console.error("Add cart item error:", describeError(error));

    return res.status(400).json({
      success: false,
      message: publicMessage(error),
    });
  }
};

// UPDATE CART ITEM
const updateCartItem = async (req, res) => {
  try {
    const userId = req.user.id;
    const { itemId } = req.params;
    const { quantity } = req.body;

    const cart = await cartService.updateCartItem(
      userId,
      itemId,
      quantity
    );

    return res.status(200).json({
      success: true,
      message: "Cart item updated successfully.",
      ...cart,
    });
  } catch (error) {
    console.error("Update cart item error:", describeError(error));

    return res.status(400).json({
      success: false,
      message: publicMessage(error),
    });
  }
};

// REMOVE CART ITEM
const removeCartItem = async (req, res) => {
  try {
    const userId = req.user.id;
    const { itemId } = req.params;

    const cart = await cartService.removeCartItem(
      userId,
      itemId
    );

    return res.status(200).json({
      success: true,
      message: "Cart item removed successfully.",
      ...cart,
    });
  } catch (error) {
    console.error("Remove cart item error:", describeError(error));

    return res.status(400).json({
      success: false,
      message: publicMessage(error),
    });
  }
};

// CLEAR CART
const clearCart = async (req, res) => {
  try {
    const userId = req.user.id;

    const cart = await cartService.clearCart(userId);

    return res.status(200).json({
      success: true,
      message: "Cart cleared successfully.",
      ...cart,
    });
  } catch (error) {
    console.error("Clear cart error:", describeError(error));

    return res.status(400).json({
      success: false,
      message: publicMessage(error),
    });
  }
};

// APPLY / REMOVE COUPON
const updateCartCoupon = async (req, res) => {
  try {
    const userId = req.user.id;
    const { coupon_code } = req.body;

    const cart = await cartService.updateCartCoupon(
      userId,
      coupon_code
    );

    const memberPricing = await membershipService.priceCart(
      userId,
      cart.items || [],
      coupon_code
    );
    // For an active member the top-level totals must be the member totals (member prices, free
    // shipping), the same numbers order creation will use, not the regular-customer ones.
    const memberTotals = memberPricing?.totals
      ? {
          subtotal: memberPricing.totals.subtotal,
          discount: memberPricing.totals.discountAmount,
          taxableAmount: memberPricing.totals.taxableAmount,
          shipping: memberPricing.totals.shippingAmount,
          tax: memberPricing.totals.taxAmount,
          total: memberPricing.totals.totalAmount,
        }
      : {};

    return res.status(200).json({
      success: true,
      message: coupon_code
        ? "Coupon applied to cart successfully."
        : "Coupon removed from cart successfully.",
      ...cart,
      ...memberTotals,
      memberPricing,
    });
  } catch (error) {
    console.error("Update cart coupon error:", describeError(error));

    return res.status(400).json({
      success: false,
      message: publicMessage(error),
    });
  }
};

module.exports = {
  getCart,
  createCart,
  addCartItem,
  updateCartItem,
  removeCartItem,
  clearCart,
  updateCartCoupon,
  checkStock,
};