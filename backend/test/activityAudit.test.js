const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const express = require("express");
const AuditLog = require("../src/models/AuditLog");
const { activityAudit } = require("../src/middleware/activityAudit");
const { markAuditRecorded } = require("../src/services/activityAuditContext");

const actor = { _id: new mongoose.Types.ObjectId(), role: "customer", assignedBranch: "Bulacan" };
const target = new mongoose.Types.ObjectId();

function run({ method = "PATCH", baseUrl = "/api/tasks", path = "/:taskId/status", statusCode = 200,
  authenticated = actor, body = {}, params = { taskId: String(target) }, beforeReply } = {}) {
  const req = { method, baseUrl, route: { path }, params, body: { password: "never-record-this" } };
  const res = { statusCode, json(value) { return value; } };
  return activityAudit(req, res, async () => {
    req.authUser = authenticated;
    await beforeReply?.(req);
    return res.json(body);
  });
}

test("successful authenticated mutations write an audit record before responding, without request or response secrets", async (t) => {
  const recorded = [];
  t.mock.method(AuditLog, "create", async (event) => {
    await new AuditLog(event).validate();
    recorded.push(event);
  });
  const response = { task: { id: String(target), notes: "private service notes" }, token: "private-token" };
  assert.equal(await run({ authenticated: { ...actor, role: "technician" }, body: response }), response);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].action, "user_activity");
  assert.equal(recorded[0].entityType, "task");
  assert.equal(String(recorded[0].entityId), String(target));
  assert.equal(recorded[0].description, "Work order status updated");
  assert.equal(recorded[0].branch, "Bulacan");
  assert.equal(recorded[0].changeDetails.after.actorRole, "technician");
  assert.doesNotMatch(JSON.stringify(recorded[0]), /private|never-record-this/);
});

test("audit records distinguish a verified sign-in and staff account creation from unverified authentication traffic", async (t) => {
  const recorded = [];
  t.mock.method(AuditLog, "create", async (event) => { recorded.push(event); });
  await run({ method: "POST", baseUrl: "/api/auth", path: "/login", authenticated: null, body: { requiresEmailVerification: true } });
  const timestamp = new Date("2026-12-19T00:00:00Z");
  await run({ method: "POST", baseUrl: "/api/auth", path: "/login/verify-email", authenticated: null,
    beforeReply: (req) => { req.auditActivity = { actor, entityId: actor._id, entityType: "user", action: "user_login", description: "Sign-in verified", timestamp }; } });
  const admin = { ...actor, role: "superadmin" };
  await run({ method: "POST", baseUrl: "/api/users", path: "/staff", authenticated: admin,
    params: {}, body: { user: { id: String(target), assignedBranch: "Cavite" }, tempPassword: "private-password" } });
  assert.deepEqual(recorded.map((event) => event.action), ["user_login", "user_registered"]);
  assert.equal(recorded[0].createdAt, timestamp);
  assert.equal(String(recorded[1].user), String(admin._id));
  assert.equal(String(recorded[1].entityId), String(target));
  assert.equal(recorded[1].branch, "Cavite");
  assert.doesNotMatch(JSON.stringify(recorded), /private-password/);
});

test("detailed audits, failed actions, repeated submissions, reads and background token registration do not create redundant entries", async (t) => {
  const create = t.mock.method(AuditLog, "create", async () => {});
  await run({ beforeReply: () => markAuditRecorded(actor._id) });
  await run({ statusCode: 403 });
  await run({ body: { success: false } });
  await run({ body: { replayed: true } });
  await run({ body: { duplicate: true } });
  await run({ method: "GET" });
  await run({ method: "POST", baseUrl: "/api/notifications", path: "/push-token" });
  assert.equal(create.mock.callCount(), 0);
});

test("an audit write failure leaves the already-completed operation response intact", async (t) => {
  t.mock.method(console, "error", () => {});
  t.mock.method(AuditLog, "create", async () => { throw new Error("Unavailable"); });
  const response = { ok: true };
  assert.equal(await run({ body: response }), response);
});

test("Express route templates identify newly created records and omit personal data from API activity", async (t) => {
  const recorded = [];
  t.mock.method(AuditLog, "create", async (event) => { recorded.push(event); });
  const app = express();
  app.use(express.json());
  app.use("/api", activityAudit);
  const router = express.Router();
  router.use((req, _res, next) => { req.authUser = actor; next(); });
  router.post("/", (_req, res) => res.status(201).json({ order: { id: String(target) } }));
  app.use("/api/orders", router);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/orders`, { method: "POST" });
    assert.equal(response.status, 201);
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].description, "Order created");
    assert.equal(recorded[0].changeDetails.after.route, "POST /api/orders");
    assert.equal(String(recorded[0].entityId), String(target));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
