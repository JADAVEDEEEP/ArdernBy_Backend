const test = require("node:test");
const assert = require("node:assert/strict");
const { canTransition, isFinal, FORWARD } = require("../utils/order-state");

test("the normal path moves forward: Processing -> Confirmed -> Packed -> Shipped -> Delivered -> Returned", () => {
  const path = ["Processing", "Confirmed", "Packed", "Shipped", "Delivered", "Returned"];
  for (let i = 0; i < path.length - 1; i += 1) assert.equal(canTransition(path[i], path[i + 1]), true, `${path[i]} -> ${path[i + 1]}`);
});

test("steps may be skipped forward (a COD order starts Confirmed, an admin may ship straight from Confirmed)", () => {
  assert.equal(canTransition("Confirmed", "Shipped"), true);
  assert.equal(canTransition("Processing", "Packed"), true);
});

test("backward and sideways moves are blocked", () => {
  for (const [from, to] of [["Shipped", "Confirmed"], ["Shipped", "Packed"], ["Packed", "Confirmed"], ["Delivered", "Shipped"], ["Delivered", "Processing"], ["Confirmed", "Processing"]]) {
    assert.equal(canTransition(from, to), false, `${from} -> ${to}`);
  }
});

test("Cancelled and Returned are final: nothing leaves them", () => {
  for (const to of Object.keys(FORWARD)) {
    if (to === "Cancelled") continue;
    assert.equal(canTransition("Cancelled", to), false);
  }
  for (const to of Object.keys(FORWARD)) {
    if (to === "Returned") continue;
    assert.equal(canTransition("Returned", to), false);
  }
  assert.equal(isFinal("Cancelled"), true);
  assert.equal(isFinal("Returned"), true);
  assert.equal(isFinal("Shipped"), false);
});

test("a delivered order cannot be cancelled (it can only be returned)", () => {
  assert.equal(canTransition("Delivered", "Cancelled"), false);
  assert.equal(canTransition("Delivered", "Returned"), true);
});

test("an order can be cancelled before delivery", () => {
  for (const from of ["Processing", "Confirmed", "Packed"]) assert.equal(canTransition(from, "Cancelled"), true, from);
});

test("repeating the current status is a harmless no-op; unknown statuses are refused; case is ignored", () => {
  assert.equal(canTransition("Shipped", "Shipped"), true);
  assert.equal(canTransition("shipped", "DELIVERED"), true);
  assert.equal(canTransition("Teleported", "Shipped"), false);
  assert.equal(canTransition("Shipped", "Nope"), false);
  assert.equal(canTransition(null, "Shipped"), false);
});
