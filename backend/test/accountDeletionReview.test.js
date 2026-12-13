const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const User = require("../src/models/User");
const AuditLog = require("../src/models/AuditLog");
const { deleteAccount, deleteUserById, listAccountAudit, listAccountDirectory, reviewDeletionRequest } = require("../src/controllers/userController");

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
  });
  let skipped;
  t.mock.method(User, "find", (filter) => {
    assert.equal(filter.role, "customer");
    assert.equal(filter.$or[0].username.test("mina.reyes"), true);
    assert.equal(filter.$or[0].username.test("minaxreyes"), false);
    return { select: () => ({ sort: () => ({ skip: (count) => {
      skipped = count;
      return { limit: () => ({ lean: async () => [account] }) };
    } }) }) };
  });
  t.mock.method(User, "countDocuments", async () => 28);
  const res = await listAccountDirectory({ query: { page: "2", role: "customer", search: "mina.reyes" } }, response());
  assert.equal(skipped, 25);
  assert.equal(res.body.accounts[0].username, "mina.reyes");
  assert.equal(res.body.accounts[0].role, "customer");
  assert.equal("passwordHash" in res.body.accounts[0], false);
  assert.equal("address" in res.body.accounts[0], false);
  assert.equal("registrationDevice" in res.body.accounts[0], false);
  assert.equal("registrationDevice" in account.toJSON(), false);
  assert.equal(User.schema.path("registrationDevice").options.select, false);
});

test("System activity reads saved events across branches and omits private audit fields", async (t) => {
  const actor = new User({ alias: "staff.audit", role: "superadmin" });
  const entityId = new mongoose.Types.ObjectId();
  const log = {
    _id: new mongoose.Types.ObjectId(), user: actor._id, entityId, entityType: "restock_order",
    action: "restock_order_received", branch: "Bulacan", description: "Received 5 units",
    createdAt: new Date("2026-12-05T06:00:00Z"), ipAddress: "192.0.2.5", changeDetails: { before: { internal: true } },
  };
  const auditQuery = {
    select(fields) {
      assert.ok(fields.includes("description"));
      assert.ok(!fields.includes("ipAddress"));
      return this;
    },
    sort(sort) { assert.deepEqual(sort, { createdAt: -1, _id: -1 }); return this; },
    skip(count) { assert.equal(count, 25); return this; },
    limit(count) { assert.equal(count, 25); return this; },
    async lean() { return [log]; },
  };
  t.mock.method(AuditLog, "find", (filter) => {
    assert.deepEqual(filter, {});
    return auditQuery;
  });
  t.mock.method(AuditLog, "countDocuments", async () => 26);
  t.mock.method(User, "find", (filter) => {
    assert.deepEqual(filter._id.$in, [String(actor._id)]);
    return { select: () => ({ lean: async () => [actor] }) };
  });

  const res = await listAccountAudit({ query: { scope: "system", page: "2" } }, response());
  assert.equal(res.body.total, 26);
  const [entry] = res.body.logs;
  assert.equal(entry.timestamp, log.createdAt);
  assert.equal(entry.actor, "staff.audit");
  assert.equal(entry.branch, "Bulacan");
  assert.equal(entry.entityId, String(entityId));
  assert.equal(entry.description, "Received 5 units");
  assert.equal("ipAddress" in entry, false);
  assert.equal("changeDetails" in entry, false);
});

test("Account history uses stored timestamps and returns null for an unrecorded sign-in", async (t) => {
  const createdAt = new Date("2025-09-02T06:00:00Z");
  const lastLogin = new Date("2026-12-12T06:00:00Z");
  const fixtures = [
    new User({ role: "customer", alias: "signed.in", createdAt, lastLogin, passwordHash: "unused" }),
    new User({ role: "customer", alias: "no.signin" }),
  ];
  t.mock.method(User, "find", (filter) => {
    assert.equal(filter.role, "customer");
    assert.equal(filter.$or[0].username.test("signed.in"), true);
    assert.equal(filter.$or[0].username.test("signedxin"), false);
    assert.deepEqual(filter.accountStatus, { $ne: "deleted" });
    return {
      select(fields) {
        assert.ok(fields.includes("lastLogin"));
        return this;
      },
      sort() { return this; },
      skip() { return this; },
      limit() { return this; },
      async lean() { return fixtures; },
    };
  });
  t.mock.method(User, "countDocuments", async () => 2);
  const res = await listAccountAudit({ query: { scope: "history", role: "customer", search: "signed.in" } }, response());
  const [signedIn, unrecorded] = res.body.accounts;
  assert.equal(signedIn.createdAt.toISOString(), createdAt.toISOString());
  assert.equal(signedIn.lastLogin.toISOString(), lastLogin.toISOString());
  assert.equal(unrecorded.lastLogin, null);
  assert.equal(unrecorded.createdAt, null);
  assert.equal("passwordHash" in signedIn, false);
  assert.equal((await listAccountAudit({ query: { scope: "invalid" } }, response())).statusCode, 400);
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
