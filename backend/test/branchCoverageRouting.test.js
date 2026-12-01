const test = require("node:test");
const assert = require("node:assert/strict");
const BranchCoverage = require("../src/models/BranchCoverage");
const { clearBranchCoverageCache, resolveConfiguredBranch } = require("../src/services/branchCoverageService");
const { listAddresses } = require("../src/controllers/userController");
const { me } = require("../src/controllers/authController");
const { createOrder } = require("../src/controllers/orderController");
const { requireAuth, invalidateAuthCache } = require("../src/middleware/auth");
const User = require("../src/models/User");
const jwt = require("jsonwebtoken");
const env = require("../src/config/env");

test("province ownership wins over stale cross-branch coverage; unknown areas stay unsupported", async (t) => {
  t.mock.method(BranchCoverage, "bulkWrite", async () => {});
  t.mock.method(BranchCoverage, "find", () => ({
    select() { return this; },
    sort() { return this; },
    lean: async () => [
      { name: "Cavite", coverageAreas: ["bacoor", "dasmarinas", "paranaque"], nearbyBranches: [], active: true },
      { name: "Laguna", coverageAreas: ["laguna", "cavite", "cabuyao"], nearbyBranches: [], active: true },
    ],
  }));
  clearBranchCoverageCache();
  assert.equal((await resolveConfiguredBranch({ city: "Imus", province: "Cavite" }))?.name, "Cavite");
  assert.equal((await resolveConfiguredBranch({ city: "Cabuyao", province: "Laguna" }))?.name, "Laguna");
  assert.equal((await resolveConfiguredBranch({ city: "City of Parañaque", province: "Metro Manila" }))?.name, "Cavite");
  assert.equal(await resolveConfiguredBranch({ city: "Unknown City", province: "Unknown Province" }), null);
  clearBranchCoverageCache();
});

test("shop address reads can resolve the default delivery branch in the same response", async (t) => {
  t.mock.method(BranchCoverage, "bulkWrite", async () => {});
  t.mock.method(BranchCoverage, "find", () => ({
    select() { return this; },
    sort() { return this; },
    lean: async () => [
      { name: "Cavite", coverageAreas: ["bacoor"], nearbyBranches: [], active: true },
      { name: "Laguna", coverageAreas: ["cabuyao"], nearbyBranches: [], active: true },
    ],
  }));
  clearBranchCoverageCache();
  t.after(clearBranchCoverageCache);
  const addresses = [
    { city: "Cabuyao", province: "Laguna" },
    { city: "Bacoor", province: "Cavite", isDefault: true },
  ];
  const res = { json(result) { return result; } };
  assert.deepEqual(await listAddresses({ authUser: { addresses } }, res), { addresses });
  const query = { resolveDeliveryBranch: "true" };
  assert.deepEqual(await listAddresses({ authUser: { addresses }, query }, res), { addresses, deliveryBranch: "Cavite" });
  assert.deepEqual(await listAddresses({ authUser: { addresses: [] }, query }, res), { addresses: [], deliveryBranch: "" });
});

test("delivery address and mobile session reads use the correct recipient or legacy account phone", async () => {
  const addresses = [
    { _id: "legacy", phone: "" },
    { _id: "recipient", phone: "+63 918-234-5678" },
    { _id: "invalid", phone: "ref:09123456789" },
  ];
  const authUser = { role: "customer", phone: "+63 912-345-6789", addresses };
  const res = { json(result) { return result; } };
  const expected = ["09123456789", "09182345678", "ref:09123456789"];
  assert.deepEqual((await listAddresses({ authUser }, res)).addresses.map(({ phone }) => phone), expected);
  assert.deepEqual((await me({ authUser }, res)).user.addresses.map(({ phone }) => phone), expected);
  assert.equal(addresses[0].phone, "");
  assert.equal((await listAddresses({ authUser: { ...authUser, phone: "invalid" } }, res)).addresses[0].phone, "");
});

test("address and checkout session reads can see a phone update despite a warm account cache", async (t) => {
  const user = new User({ role: "customer", phone: "09123456789" });
  const current = User.hydrate({ ...user.toObject(), phone: "09182345678" });
  let record = user;
  t.mock.method(User, "findById", () => record);
  t.mock.method(BranchCoverage, "bulkWrite", async () => {});
  t.mock.method(BranchCoverage, "find", () => ({
    select() { return this; }, sort() { return this; }, lean: async () => [],
  }));
  clearBranchCoverageCache();
  t.after(() => {
    clearBranchCoverageCache();
    invalidateAuthCache(user.id);
  });

  const token = jwt.sign({ sub: user.id, role: "customer" }, env.jwtSecret);
  const readPhone = (originalUrl, query) => {
    const req = { originalUrl, query, method: "GET", headers: { authorization: `Bearer ${token}` } };
    return requireAuth(req, {}, () => req.authUser.phone);
  };
  assert.equal(await readPhone("/api/auth/me"), "09123456789");
  record = current;
  assert.equal(await readPhone("/api/users/addresses"), "09182345678");
  assert.equal(await readPhone("/api/auth/me?fresh=true", { fresh: "true" }), "09182345678");
});

test("order validation keeps the selected address and its own phone", async (t) => {
  t.mock.method(BranchCoverage, "bulkWrite", async () => {});
  t.mock.method(BranchCoverage, "find", () => ({
    select() { return this; }, sort() { return this; }, lean: async () => [],
  }));
  clearBranchCoverageCache();
  t.after(clearBranchCoverageCache);
  const location = {
    name: "Test Recipient", street: "Test Street", city: "Bacoor", province: "Cavite",
    barangay: "Molino I", region: "CALABARZON", postalCode: "4102",
  };
  const submit = (addressId, accountPhone) => {
    const authUser = { phone: accountPhone, addresses: [
      { ...location, _id: "legacy", phone: "" },
      { ...location, _id: "invalid", phone: "abc09123456789" },
      { ...location, _id: "recipient", phone: "+63 918-234-5678", isDefault: true },
    ] };
    const req = { authUser, get: () => "", body: { addressId, address: { ...location, phone: "09123456789" }, items: [{}] } };
    const res = { set() {}, status(code) { this.statusCode = code; return this; }, json(data) { return { ...data, status: this.statusCode }; } };
    return createOrder(req, res);
  };
  const missing = await submit("legacy", "");
  assert.equal(missing.status, 400);
  assert.match(missing.message, /phone number is missing/);
  const invalid = await submit("invalid", "09123456789");
  assert.equal(invalid.status, 400);
  assert.match(invalid.message, /phone number must be a valid Philippine mobile number/);
  const deleted = await submit("deleted", "09123456789");
  assert.equal(deleted.status, 400);
  assert.match(deleted.message, /no longer available/);

  // Valid contacts reach branch routing. No coverage is configured in this fixture.
  await assert.rejects(submit("legacy", "+63 912-345-6789"), /outside the configured service areas/);
  await assert.rejects(submit("recipient", ""), /outside the configured service areas/);
});
