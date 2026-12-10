const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const User = require("../src/models/User");
const AuditLog = require("../src/models/AuditLog");
const { deleteAccount, deleteUserById, listAccountDirectory, reviewDeletionRequest } = require("../src/controllers/userController");

const response = () => ({
  statusCode: 200,
  set() { return this; },
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; },
});

test("self deletion queues one request, keeps the account active, and rejects a stale or unauthorized review", async (t) => {
  const customer = new User({
    name_first: "Mina", name_last: "Reyes", alias: "mina.reyes", email: "mina@example.test", role: "customer",
  });
  const reviewer = new User({ role: "superadmin" });
  const events = [];
  const session = { withTransaction: (action) => action(), endSession: () => {} };
  t.mock.method(mongoose, "startSession", async () => session);
  t.mock.method(User, "findOne", () => ({ select: () => ({ session: () => customer }) }));
  t.mock.method(User, "find", () => ({ select: async () => [] }));
  t.mock.method(User, "updateOne", async (filter, update, options) => {
    assert.equal(options.session, session);
    assert.equal(String(filter._id), String(customer._id));
    if (update.$set) assert.deepEqual(Object.keys(update.$set), ["deletionRequest"]);
    if (update.$unset) assert.deepEqual(Object.keys(update.$unset), ["deletionRequest"]);
    customer.deletionRequest = update.$set?.deletionRequest;
  });
  t.mock.method(AuditLog.prototype, "save", async function (options) {
    assert.equal(options.session, session);
    events.push(this.action);
  });

  const request = { authUser: customer, body: { confirmText: "DELETE" } };
  const submitted = await deleteAccount(request, response());
  assert.equal(submitted.statusCode, 202);
  assert.equal(submitted.body.status, "pending");
  assert.equal(customer.accountStatus, "active");
  assert.equal(customer.email, "mina@example.test");
  assert.equal(await deleteAccount(request, response()).then((res) => res.statusCode), 200);
  assert.deepEqual(events, ["account_deletion_requested"]);
  const requestId = String(customer.deletionRequest._id);
  const review = { authUser: reviewer, params: { id: String(customer._id) }, body: { requestId, decision: "reject" } };

  const unauthorized = await reviewDeletionRequest({ ...review, authUser: { role: "admin" } }, response());
  assert.equal(unauthorized.statusCode, 403);
  const stale = await reviewDeletionRequest({ ...review, body: { ...review.body, requestId: String(new mongoose.Types.ObjectId()) } }, response());
  assert.equal(stale.statusCode, 409);
  const rejected = await reviewDeletionRequest(review, response());
  assert.equal(rejected.body.status, "rejected");
  assert.equal(customer.deletionRequest, undefined);
  assert.equal(customer.accountStatus, "active");
  assert.deepEqual(events, ["account_deletion_requested", "account_deletion_rejected"]);
});

test("approval submits cleanup, account deletion, and audit through the same database transaction", async (t) => {
  const customer = new User({
    name_first: "Mina", name_last: "Reyes", alias: "mina.reyes", email: "mina@example.test",
    deletionRequest: { requestedAt: new Date(), requestedBy: new mongoose.Types.ObjectId() },
  });
  const requestId = String(customer.deletionRequest._id);
  const session = { withTransaction: (action) => action(), endSession: () => {} };
  const touched = [];
  t.mock.method(mongoose, "startSession", async () => session);
  t.mock.method(User, "findOne", () => ({ select: () => ({ session: () => customer }) }));
  for (const name of ["Order", "Unit", "ServiceRequest", "Task", "ContactMessage", "Notification"]) {
    const model = require(`../src/models/${name}`);
    t.mock.method(model, name === "Notification" ? "deleteMany" : "updateMany", async (...args) => {
      assert.equal(args.at(-1).session, session);
      touched.push(name);
    });
  }
  t.mock.method(customer, "save", async ({ session: current }) => {
    assert.equal(current, session);
    touched.push("User");
  });
  t.mock.method(customer, "deleteOne", async ({ session: current }) => {
    assert.equal(current, session);
    touched.push("User");
  });
  t.mock.method(AuditLog.prototype, "save", async function (options) {
    assert.equal(options.session, session);
    assert.equal(this.changeDetails.after.requestId, requestId);
    touched.push(this.action);
  });
  const result = await reviewDeletionRequest({
    authUser: new User({ role: "superadmin" }), params: { id: String(customer._id) },
    body: { requestId, decision: "approve" },
  }, response());
  assert.equal(result.body.status, "approved");
  assert.deepEqual(touched, ["Order", "Unit", "ServiceRequest", "Task", "ContactMessage", "Notification", "User", "account_deletion_approved"]);
});

test("the directory paginates and returns only the allowed identity fields", async (t) => {
  const account = new User({
    role: "customer", email: "mina@example.test", alias: "mina.reyes", passwordHash: "unused",
    registrationDevice: { platform: "desktop_web", browser: "edge" },
  }).toObject();
  const historicalAccount = new User({ role: "customer", alias: "historical" }).toObject();
  let skipped;
  t.mock.method(User, "find", (filter) => {
    assert.equal(filter.role, "customer");
    assert.equal(filter.$or[0].username.test("mina.reyes"), true);
    assert.equal(filter.$or[0].username.test("minaxreyes"), false);
    return { select: (fields) => {
      assert.match(fields, /\+registrationDevice\b/);
      return { sort: () => ({ skip: (count) => {
        skipped = count;
        return { limit: () => ({ lean: async () => [account, historicalAccount] }) };
      } }) };
    } };
  });
  t.mock.method(User, "countDocuments", async () => 28);
  const res = await listAccountDirectory({ query: { page: "2", role: "customer", search: "mina.reyes" } }, response());
  assert.equal(skipped, 25);
  assert.equal(res.body.accounts[0].username, "mina.reyes");
  assert.equal(res.body.accounts[0].role, "customer");
  assert.deepEqual(res.body.accounts[0].registrationDevice, { platform: "desktop_web", browser: "edge" });
  assert.equal(res.body.accounts[1].registrationDevice, null);
  assert.equal("passwordHash" in res.body.accounts[0], false);
  assert.equal("address" in res.body.accounts[0], false);
});

test("branch staff cannot submit requests on another branch's accounts", async (t) => {
  const target = new User({ role: "customer", activeBranch: "Bulacan" });
  const session = { withTransaction: (action) => action(), endSession: () => {} };
  t.mock.method(mongoose, "startSession", async () => session);
  t.mock.method(User, "findOne", () => ({ select: () => ({ session: () => target }) }));
  const rejected = await deleteUserById({
    params: { id: String(target._id) },
    authUser: new User({ role: "admin", activeBranch: "Cavite" }),
  }, response());
  assert.equal(rejected.statusCode, 403);
  assert.equal(target.deletionRequest, undefined);
});

test("account directory, audit, and decisions enforce Superadmin access at the route", () => {
  const router = require("../src/routes/userRoutes");
  const restricted = [
    ["get", "/account-directory"],
    ["get", "/account-directory/audit"],
    ["patch", "/account-directory/:id/deletion-request"],
  ];
  for (const [method, path] of restricted) {
    const route = router.stack.find((layer) => layer.route?.path === path && layer.route.methods[method]);
    assert.ok(route);
    const guard = route.route.stack[0].handle;
    for (const role of ["customer", "technician", "admin", "owner", "manager"]) {
      const res = response();
      guard({ authUser: { role } }, res, () => assert.fail(`Unexpected access for ${role}`));
      assert.equal(res.statusCode, 403);
    }
    let allowed = false;
    guard({ authUser: { role: "superadmin" } }, response(), () => { allowed = true; });
    assert.equal(allowed, true);
  }
});
