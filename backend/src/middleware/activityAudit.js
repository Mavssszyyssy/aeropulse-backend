const mongoose = require("mongoose");
const AuditLog = require("../models/AuditLog");
const { activityAuditContext } = require("../services/activityAuditContext");

const MUTATIONS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const LABELS = {
  "POST /api/users/staff": "Staff account created",
  "PATCH /api/users/profile": "Profile updated",
  "PUT /api/users/profile/update": "Profile updated",
  "PATCH /api/users/location": "Location updated",
  "PATCH /api/users/settings": "Account settings updated",
  "PUT /api/users/settings/update": "Account settings updated",
  "PATCH /api/users/preferences": "Account preferences updated",
  "PATCH /api/users/privacy": "Privacy settings updated",
  "PATCH /api/users/notifications": "Notification preferences updated",
  "POST /api/users/addresses": "Delivery address added",
  "PATCH /api/users/addresses/:addressId": "Delivery address updated",
  "DELETE /api/users/addresses/:addressId": "Delivery address removed",
  "PATCH /api/users/addresses/:addressId/default": "Default delivery address changed",
  "PATCH /api/users/password": "Account password changed",
  "PATCH /api/users/:id": "Staff account updated",
  "PUT /api/users/:id/profile": "Staff profile updated",
  "PATCH /api/users/:id/status": "Account status updated",
  "POST /api/users/:id/unlock": "Account unlocked",
  "POST /api/users/account/deletion-request": "Account deletion request submitted",
  "POST /api/users/account-directory/:id/deletion-request": "Account deletion request submitted",
  "PATCH /api/users/account-directory/:id/deletion-request": "Account deletion request reviewed",
  "DELETE /api/users/account": "Account deletion request submitted",
  "DELETE /api/users/me": "Account deletion request submitted",
  "DELETE /api/users/:id": "Account deletion request submitted",
  "POST /api/orders": "Order created",
  "PATCH /api/orders/:orderId/approve": "Order approved",
  "PATCH /api/orders/:orderId/process": "Order processing action completed",
  "PATCH /api/orders/:orderId/recovery": "Order recovery action completed",
  "PATCH /api/orders/:orderId/refund-review": "Refund review updated",
  "POST /api/orders/:orderId/paymongo/checkout": "Payment checkout requested",
  "POST /api/orders/:orderId/payment/checkout": "Payment checkout requested",
  "POST /api/orders/:orderId/paymongo/verify": "Payment verification requested",
  "POST /api/orders/:orderId/payment/verify": "Payment verification requested",
  "PATCH /api/orders/me/:orderId/cancel-request": "Order cancellation requested",
  "POST /api/service-requests": "Service request created",
  "POST /api/service-requests/me": "Service request submitted",
  "PATCH /api/service-requests/:id/status": "Service request status updated",
  "PATCH /api/service-requests/:id/quote": "Service quotation updated",
  "POST /api/tasks": "Work order created",
  "PATCH /api/tasks/:taskId/accept": "Work order accepted",
  "PATCH /api/tasks/:taskId/check-in": "Technician checked in",
  "PATCH /api/tasks/:taskId/arrival-validation": "Technician arrival confirmed",
  "PATCH /api/tasks/:taskId/visit-attempt": "Visit attempt submitted",
  "PATCH /api/tasks/:taskId/next-visit": "Next visit scheduled",
  "PATCH /api/tasks/:taskId/cod-collection": "Cash collection confirmed",
  "PATCH /api/tasks/:taskId/service-payment": "Service payment recorded",
  "PATCH /api/tasks/:taskId/amp-registration": "AC unit registered",
  "PATCH /api/tasks/:taskId": "Work order updated",
  "PATCH /api/tasks/:taskId/status": "Work order status updated",
  "POST /api/products": "Product created",
  "PATCH /api/products/:productId/restock": "Product stock replenished",
  "PATCH /api/products/:productId/stock": "Branch stock updated",
  "PATCH /api/products/:productId/serial-units/:serialNumber": "Product serial unit updated",
  "PATCH /api/products/:productId": "Product updated",
  "PATCH /api/products/:productId/archive": "Product archived",
  "PATCH /api/products/:productId/restore": "Product restored",
  "DELETE /api/products/:productId": "Product removed from catalog",
  "POST /api/reorders": "Reorder request created",
  "PATCH /api/reorders/:reorderId": "Reorder request reviewed",
  "POST /api/inventory-change-requests": "Inventory change requested",
  "PATCH /api/inventory-change-requests/:id/approve": "Inventory change approved",
  "PATCH /api/inventory-change-requests/:id/reject": "Inventory change rejected",
  "POST /api/restock-orders": "Restock order created",
  "PATCH /api/restock-orders/:id/receive": "Restock order received",
  "PATCH /api/restock-orders/:id/signal": "Restock order signalled",
  "PATCH /api/restock-orders/:id/cancel": "Restock order cancelled",
  "POST /api/parts-requests": "Parts request submitted",
  "PATCH /api/parts-requests/:requestId/status": "Parts request reviewed",
  "POST /api/amp/requests/:requestId/pre-assessment": "Service request assessment generated",
  "POST /api/amp/tasks/:taskId/pre-assessment": "Before-maintenance assessment generated",
  "POST /api/amp/tasks/:taskId/future-prediction": "Future-issue assessment generated",
  "PATCH /api/amp/tasks/:taskId/:phase/review": "Maintenance assessment reviewed",
  "PATCH /api/amp/units/:unitId/room-size": "AC unit room size updated",
  "POST /api/amp/units/:unitId/complete-service": "AC maintenance completed",
  "POST /api/warranties/units/:unitId/claims": "Warranty claim submitted",
  "PATCH /api/warranties/units/:unitId/claims/:claimId": "Warranty claim reviewed",
  "POST /api/branches": "Branch created",
  "PUT /api/branches/:branchName": "Branch coverage updated",
  "PUT /api/system-settings/email-domains": "Email domain settings updated",
  "POST /api/contact-messages": "Support inquiry submitted",
  "PATCH /api/contact-messages/:id": "Support inquiry updated",
  "POST /api/ai/maintenance-recommendation": "AI maintenance recommendation requested",
  "POST /api/ai/amp-report": "AI maintenance report requested",
  "POST /api/ai/customer-chat": "Customer AI inquiry submitted",
  "PATCH /api/notifications/me/read-all": "Notifications marked as read",
  "POST /api/notifications/read-all": "Notifications marked as read",
  "PATCH /api/notifications/:id/read": "Notification marked as read",
  "PATCH /api/notifications/:id/archive": "Notification archived",
  "PATCH /api/notifications/me/archive-all": "Notifications archived",
  "PATCH /api/notifications/me/archive-selected": "Selected notifications archived",
  "PATCH /api/notifications/:id/restore": "Notification restored",
};

const RESOURCES = {
  "/api/users": ["user", "user", "id"],
  "/api/orders": ["order", "order", "orderId"],
  "/api/products": ["product", "product", "productId"],
  "/api/tasks": ["task", "task", "taskId"],
  "/api/service-requests": ["service_request", "request", "id"],
  "/api/parts-requests": ["parts_request", "request", "requestId"],
  "/api/reorders": ["reorder_request", "reorder", "reorderId"],
  "/api/inventory-change-requests": ["inventory_change_request", "request", "id"],
  "/api/restock-orders": ["restock_order", "restockOrder", "id"],
  "/api/contact-messages": ["contact_message", "message", "id"],
  "/api/notifications": ["notification", "notification", "id"],
  "/api/warranties": ["unit", "unit", "unitId"],
};

const objectId = (value) => mongoose.isObjectIdOrHexString(value) ? value : undefined;

function buildActivity(req, body) {
  const explicit = req.auditActivity;
  const actor = explicit?.actor || req.authUser;
  if (!objectId(actor?._id) || typeof req.route?.path !== "string") return null;
  const suffix = req.route.path === "/" ? "" : req.route.path;
  const route = `${req.method} ${req.baseUrl}${suffix}`;
  // Device-token refreshes run automatically in the mobile client and do not
  // represent an auditable user decision. Never inspect their payloads.
  if (req.baseUrl === "/api/notifications" && suffix === "/push-token") return null;

  const staffCreated = route === "POST /api/users/staff";
  const resource = req.baseUrl === "/api/amp"
    ? suffix.startsWith("/tasks/") ? RESOURCES["/api/tasks"]
      : suffix.startsWith("/requests/") ? ["service_request", "request", "requestId"]
        : ["unit", "unit", "unitId"]
    : RESOURCES[req.baseUrl];
  const [resourceType, responseKey, paramKey] = resource || [];
  const target = body?.[responseKey];
  const entityId = explicit?.entityId || objectId(req.params?.[paramKey])
    || objectId(target?.id || target?._id) || (resourceType === "user" && !staffCreated ? actor._id : undefined);
  const branch = explicit?.branch ?? (target?.stockSourceBranch || target?.customerBranch || target?.assignedBranch
    || target?.branch || body?.branch?.name || req.activeBranch || actor.assignedBranch || actor.activeBranch || "");
  return {
    action: explicit?.action || (staffCreated ? "user_registered" : "user_activity"),
    user: actor._id,
    entityType: explicit?.entityType || (entityId ? resourceType : "activity"),
    ...(entityId ? { entityId } : {}),
    branch: typeof branch === "string" ? branch : "",
    description: explicit?.description || LABELS[route] || `Completed ${route}`,
    changeDetails: { after: { actorRole: actor.role, route } },
    ...(explicit?.timestamp ? { createdAt: explicit.timestamp } : {}),
  };
}

function activityAudit(req, res, next) {
  if (!MUTATIONS.has(req.method)) return next();
  const context = { recordedActors: new Set() };
  const send = res.json.bind(res);
  res.json = function auditedJson(body) {
    if (res.statusCode < 200 || res.statusCode >= 300 || body?.success === false || body?.replayed === true || body?.duplicate === true) return send(body);
    const event = buildActivity(req, body);
    if (!event || context.recordedActors.has(String(event.user))) return send(body);
    // Wait for the insert before sending the response, including in serverless
    // deployments. A logging error must not turn a committed action into a retry.
    return AuditLog.create(event).catch((error) => {
      console.error("Unable to record user activity:", event.action, event.changeDetails.after.route, error.name);
    }).then(() => send(body));
  };
  return activityAuditContext.run(context, next);
}

module.exports = { activityAudit, buildActivity };
