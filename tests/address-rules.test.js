const test = require("node:test");
const assert = require("node:assert/strict");

const v = require("../utils/address-validation");
const pin = require("../services/pincode.service");

const ok = { name: "Rohan Shah", phone: "+91 98765-43210", pincode: "380006", address: "12 Sample Society, Ranip", city: "Ahmedabad", state: "Gujarat" };

test("a good address is cleaned and the phone is normalised to 10 digits", () => {
  const { value, errors } = v.validateAddress({ ...ok, name: "  Rohan   Shah ", address: "12   Sample\tSociety, Ranip" });
  assert.deepEqual(errors, {});
  assert.equal(value.name, "Rohan Shah");
  assert.equal(value.phone, "9876543210");
  assert.equal(value.address, "12 Sample Society, Ranip");
});

test("phone: accepts +91 / 0 / 91 prefixes, rejects anything that is not an Indian mobile", () => {
  for (const good of ["9876543210", "+919876543210", "09876543210", "98765 43210", "919876543210"]) {
    assert.equal(v.normalizeIndianMobile(good), "9876543210", good);
  }
  for (const bad of ["", "12345", "5876543210", "98765432101", "abcdefghij", null, undefined]) {
    assert.equal(v.normalizeIndianMobile(bad), null, String(bad));
  }
});

test("rejects objects/arrays smuggled into fields, control characters and tags", () => {
  assert.ok(v.validateAddress({ ...ok, name: { $ne: 1 } }).errors.name);
  assert.ok(v.validateAddress({ ...ok, city: ["Pune"] }).errors.city);
  const { value } = v.validateAddress({ ...ok, address: "12 Park <b>Street</b>\u0000 Pune" });
  assert.ok(!/[<>\u0000]/.test(value.address));
  assert.ok(v.validateAddress({ ...ok, name: "x".repeat(101) }).errors.name);
  assert.ok(v.validateAddress({ ...ok, address: "y".repeat(301) }).errors.address);
});

test("pincode must be 6 digits and cannot start with 0", () => {
  for (const bad of ["012345", "12345", "1234567", "abcdef", ""]) {
    assert.ok(v.validateAddress({ ...ok, pincode: bad }).errors.pincode, bad);
  }
  assert.deepEqual(v.validateAddress({ ...ok, pincode: "380006" }).errors, {});
});

test("the fingerprint treats formatting differences as the same address", () => {
  const a = v.addressFingerprint({ name: "Rohan Shah", phone: "9876543210", pincode: "380006", address: "12, Sample Society" });
  const b = v.addressFingerprint({ name: "rohan  shah", phone: "9876543210", pincode: "380006", address: "12 sample society" });
  assert.equal(a, b);
});

const reply = (body, okFlag = true) => async () => ({ ok: okFlag, json: async () => body });
const found = (state) => reply([{ Status: "Success", PostOffice: [{ State: state }] }]);

test("pincode lookup: matching state passes, wrong state is flagged with the real one", async () => {
  pin.clearCache();
  assert.deepEqual(await pin.checkPincodeState({ pincode: "380006", state: "Gujarat" }, found("Gujarat")), { checked: true, ok: true });
  pin.clearCache();
  const wrong = await pin.checkPincodeState({ pincode: "380006", state: "Maharashtra" }, found("Gujarat"));
  assert.equal(wrong.ok, false);
  assert.match(wrong.message, /belongs to Gujarat/);
});

test("pincode lookup: spelling aliases and case do not reject a correct customer", async () => {
  pin.clearCache();
  assert.equal((await pin.checkPincodeState({ pincode: "751001", state: "odisha" }, found("Orissa"))).ok, true);
  pin.clearCache();
  assert.equal((await pin.checkPincodeState({ pincode: "380006", state: "GUJARAT " }, found("Gujarat"))).ok, true);
});

test("pincode lookup: an unknown pincode is flagged", async () => {
  pin.clearCache();
  const res = await pin.checkPincodeState({ pincode: "999999", state: "Gujarat" }, reply([{ Status: "Error", PostOffice: null }]));
  assert.equal(res.checked, true);
  assert.equal(res.ok, false);
});

test("pincode lookup outage (network error, bad status, bad JSON) never blocks an order", async () => {
  pin.clearCache();
  const boom = async () => { throw new Error("ECONNRESET"); };
  assert.deepEqual(await pin.checkPincodeState({ pincode: "380006", state: "Gujarat" }, boom), { checked: false, ok: true });
  assert.deepEqual(await pin.checkPincodeState({ pincode: "380006", state: "Gujarat" }, reply({}, false)), { checked: false, ok: true });
  const badJson = async () => ({ ok: true, json: async () => { throw new Error("bad json"); } });
  assert.deepEqual(await pin.checkPincodeState({ pincode: "380006", state: "Gujarat" }, badJson), { checked: false, ok: true });
});
