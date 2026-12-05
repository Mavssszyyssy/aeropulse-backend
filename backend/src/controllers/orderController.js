const crypto = require("crypto");
const { isCodOrder, hasCodCollection } = require("../utils/codPayment");
const Order = require("../models/Order");
const Product = require("../models/Product");
const { parsePositiveWholeQuantity } = require("../domain/quantityValidation");
const Task = require("../models/Task");
const { createDedupedNotification, notifyOperationalStaff } = require("../services/operationalNotificationService");
const User = require("../models/User");
const AuditLog = require("../models/AuditLog");
const Unit = require("../models/Unit");
const mongoose = require("mongoose");
const env = require("../config/env");
const { validatePostalCodeForAddress } = require("../utils/postalCodeValidation");
const { isValidPhMobile, resolveDeliveryPhone } = require("../utils/phMobile");
const { calculateMaintenanceRecommendation } = require("../domain/ampMaintenanceService");
const { resolveOrderPaymentStatus } = require("../domain/orderPayment");
const { shouldActivateOrderTask } = require("../domain/orderTaskActivation");
const { assertNoTaskScheduleConflict } = require("../domain/taskScheduleConflict");
const { getWorkOrderAppointmentError } = require("../utils/scheduling");
const { ensureSampleInventory } = require("./productController");
const { canSendEmail, sendEmail } = require("../utils/email");
const { orderEmail } = require("../services/orderEmailTemplates");
const {
  getBranchSearchOrder,
  resolvePreferredBranch,
} = require("../domain/branchRouting");
const {
  PaymongoError,
  createCheckoutSession,
  expireCheckoutSession,
  getCheckoutSession,
  isConfigured: isPaymongoConfigured,
  getConfigurationError: getPaymongoConfigurationError,
} = require("../services/paymongoClient");
const {
  XenditError,
  createPaymentSession,
  getPaymentSession,
  isConfigured: isXenditConfigured,
  getConfigurationError: getXenditConfigurationError,
  verifyWebhookToken: verifyXenditWebhookToken,
} = require("../services/xenditClient");
const {
  MAX_GCASH_PAYMENT_ATTEMPTS,
  GCASH_PAYMENT_LIMIT_MESSAGE,
  storedGcashPaymentAttemptCount,
  gcashPaymentAttemptCount,
  gcashPaymentAttemptsRemaining,
  gcashRetryLimitReached,
  gcashRetryableStatus,
} = require("../domain/gcashPaymentAttempts");

const PAYMONGO_CHECKOUT_TIMEOUT_MS = 30 * 60 * 1000;
const PAYMONGO_EXPIRY_RECHECK_MS = 5 * 60 * 1000;

const workflowLabel = (status, deliveryStatus = "") => {
  switch (status) {
    case "to_pay":
      return "TO PAY";
    case "to_deliver":
      return "TO DELIVER";
    case "to_dispatch":
      return String(deliveryStatus || "").toLowerCase() === "dispatched" ? "DISPATCHED" : "TO DISPATCH";
    case "to_install":
      return "TO INSTALL";
    case "for_rescheduling":
      return "FOR RESCHEDULING";
    case "complete":
      return "COMPLETE";
    default:
      return "CANCELLED";
  }
};

const fulfillmentStages = {
  placed: "Order Placed",
  confirmed: "Order Confirmed",
  preparing: "Preparing",
  dispatched: "Dispatched",
  out_for_delivery: "Out for Delivery",
  arrived: "Arrived",
  installation: "Installation",
  completed: "Completed",
  cancelled: "Cancelled",
  failed_installation: "Failed to Install",
  for_rescheduling: "For Rescheduling",
  revisit_confirmed: "Revisit Confirmed",
};

const appendFulfillmentEvent = (order, stage, detail = "", timestamp = new Date()) => {
  if (!order || !fulfillmentStages[stage]) return;
  const existing = Array.isArray(order.fulfillmentTimeline)
    ? order.fulfillmentTimeline
    : [];
  // A stage is a milestone, not an activity feed. Keeping one entry per
  // stage prevents duplicate tracking tickets when a request is retried.
  if (existing.some((event) => String(event?.stage || "") === stage)) return;
  order.fulfillmentTimeline = [
    ...existing,
    { stage, label: fulfillmentStages[stage], detail: String(detail || ""), timestamp },
  ];
};

const buildTrackingTimeline = (order = {}, task = null) => {
  const stageOrder = [
    "placed",
    "confirmed",
    "preparing",
    "dispatched",
    "out_for_delivery",
    "arrived",
    "installation",
    "failed_installation",
    "for_rescheduling",
    "revisit_confirmed",
    "completed",
    "cancelled",
  ];
  const stageRank = new Map(stageOrder.map((stage, index) => [stage, index]));
  const checkedIn = require("../domain/taskWorkflow").hasVerifiedTaskCheckIn(task);
  const stored = Array.isArray(order.fulfillmentTimeline)
    ? order.fulfillmentTimeline.map((event) => ({
        stage: String(event?.stage || ""),
        label: String(event?.label || fulfillmentStages[event?.stage] || "Update"),
        detail: String(event?.detail || ""),
        timestamp: event?.timestamp || null,
      })).filter((event) => event.stage && (!task || checkedIn || !["arrived", "installation"].includes(event.stage)))
    : [];
  const byStage = new Map(stored.map((event) => [event.stage, event]));
  const ensure = (stage, timestamp, detail = "") => {
    if (!timestamp || byStage.has(stage)) return;
    byStage.set(stage, { stage, label: fulfillmentStages[stage], detail, timestamp });
  };

  ensure("placed", order.createdAt, "Order submitted");
  if (["to_deliver", "to_dispatch", "to_install", "for_rescheduling", "complete"].includes(order.workflowStatus)) {
    // Older COD orders did not persist these two milestones. Infer them from
    // dispatch when possible so a later order.updatedAt value cannot make the
    // beginning of the journey appear after arrival or completion.
    const preparationTimestamp = order.paymongo?.paidAt || order.xendit?.paidAt
      || order.dispatchedAt
      || byStage.get("dispatched")?.timestamp
      || order.updatedAt;
    ensure("confirmed", preparationTimestamp, "Order approved");
    ensure("preparing", preparationTimestamp, "Preparing your assigned unit");
  }
  if (["to_dispatch", "to_install", "complete"].includes(order.workflowStatus) && order.dispatchedAt) {
    ensure("dispatched", order.dispatchedAt || order.updatedAt, "Order dispatched");
  }
  const taskStatus = String(task?.status || "").toLowerCase();
  const arrivedAt = checkedIn ? task.payload.checkIn.checkedInAt : null;
  const onTheWayAt = task?.payload?.onTheWayAt || (taskStatus === "on-the-way" ? task?.updatedAt : null);
  const installationStartedAt = task?.payload?.installationStartedAt || arrivedAt || task?.updatedAt;
  if (onTheWayAt) {
    ensure("out_for_delivery", onTheWayAt, "Technician is on the way");
  }
  if (checkedIn) {
    ensure("arrived", arrivedAt, "Technician arrived at the address");
  }
  if (checkedIn && (task?.payload?.installationStartedAt || ["installing", "completed"].includes(taskStatus))) {
    ensure("installation", installationStartedAt, "Installation in progress");
  }
  if (order.workflowStatus === "complete") {
    ensure("completed", task?.completedAt || order.updatedAt, "Installation completed");
  }
  if (order.workflowStatus === "cancelled") {
    ensure("cancelled", order.cancelledAt || order.updatedAt, order.cancellationReason || "Order cancelled");
  }

  const timeline = [...byStage.values()].sort((left, right) => {
    const leftRank = stageRank.get(left.stage) ?? stageOrder.length;
    const rightRank = stageRank.get(right.stage) ?? stageOrder.length;
    if (leftRank !== rightRank) return leftRank - rightRank;
    const leftTime = new Date(left.timestamp || 0).getTime();
    const rightTime = new Date(right.timestamp || 0).getTime();
    const safeLeftTime = Number.isFinite(leftTime) ? leftTime : 0;
    const safeRightTime = Number.isFinite(rightTime) ? rightTime : 0;
    return safeLeftTime - safeRightTime;
  });
  const current = timeline[timeline.length - 1] || null;
  return { timeline, currentStage: current?.stage || "placed", currentLabel: current?.label || "Order Placed" };
};

const reconcileReopenedInstallationTracking = (order, tracking) => {
  const latestVisit = [...tracking.timeline].reverse().find((event) => event.stage.startsWith("visit:"));
  const completedAt = new Date(tracking.timeline.find((event) => event.stage === "completed")?.timestamp || 0).getTime();
  if (!latestVisit || new Date(latestVisit.timestamp).getTime() <= completedAt) return tracking;

  // A later failed visit or revisit supersedes an older completion milestone.
  // Keep the stored audit history, but do not present that milestone as the
  // final customer-facing outcome of a reopened installation.
  if (order.workflowStatus === "complete") {
    const revisitScheduled = latestVisit.stage.endsWith(":scheduled");
    order.workflowStatus = revisitScheduled ? "to_dispatch" : "for_rescheduling";
    order.deliveryStatus = revisitScheduled ? "dispatched" : "for_rescheduling";
  }
  tracking.timeline = tracking.timeline.filter((event) => event.stage !== "completed");
  tracking.currentStage = latestVisit.stage;
  tracking.currentLabel = latestVisit.label;
  return tracking;
};

// Monetary amounts are calculated only on the server from the resolved
// catalogue items and destination branch. Web and mobile may display an
// estimate, but neither client is allowed to decide the stored transaction
// amount.
const DELIVERY_FEE_BY_BRANCH = {
  Bulacan: 380,
  Cavite: 350,
  Laguna: 400,
  Bataan: 420,
  Pangasinan: 550,
  Ilocos: 600,
};
const DEFAULT_DELIVERY_FEE = 400;
const VAT_RATE = 0.12;
const roundMoney = (value) => Math.round(Number(value || 0) * 100) / 100;
const calculateOrderTotals = (items = [], branch = "") => {
  const subtotal = roundMoney(
    items.reduce(
      (sum, item) => sum + Number(item.price || 0) * Number(item.quantity || 0),
      0,
    ),
  );
  const discountAmount = 0;
  const vatAmount = roundMoney((subtotal - discountAmount) * VAT_RATE);
  const shippingFee = Number(DELIVERY_FEE_BY_BRANCH[branch] || DEFAULT_DELIVERY_FEE);
  return {
    subtotal,
    vatAmount,
    shippingFee,
    discountAmount,
    total: roundMoney(subtotal - discountAmount + vatAmount + shippingFee),
  };
};

const normalizePostalCode = (value = "") => {
  const text = String(value || "").trim();
  return /^\d{4}$/.test(text) ? text : "";
};

const normalizeAddress = (address = {}, accountPhone) => {
  const rawStreet = String(
    address.street ||
      [
        address.apartmentUnit || address.apartment_unit,
        address.propertyBlockLot || address.property_block_lot,
        address.thoroughfare,
      ]
        .filter(Boolean)
        .join(", ") ||
      address.address ||
      "",
  ).trim();
  const rawAddress = String(address.address || "").trim();
  const city = String(address.city || address.municipality || "").trim();

  return {
    _id: String(address._id || address.id || "").trim(),
    label: String(address.label || "").trim(),
    type: String(address.type || "other").trim(),
    name: String(address.name || "").trim(),
    phone: resolveDeliveryPhone(address.phone, accountPhone),
    street: rawStreet || rawAddress,
    barangay: String(address.barangay || address.submunicipality || "").trim(),
    city,
    province: String(address.province || "").trim(),
    region: String(address.region || "").trim(),
    postalCode: normalizePostalCode(address.postalCode || address.postal_code),
    isDefault: Boolean(address.isDefault),
  };
};

const mergeAddress = (primary = {}, fallback = {}) =>
  normalizeAddress({
    ...fallback,
    ...primary,
    name: primary.name || fallback.name,
    phone: primary.phone || fallback.phone,
    street: primary.street || fallback.street || fallback.address,
    barangay: primary.barangay || fallback.barangay || fallback.submunicipality,
    city: primary.city || fallback.city || fallback.municipality,
    province: primary.province || fallback.province,
    region: primary.region || fallback.region,
    postalCode: primary.postalCode || primary.postal_code || fallback.postalCode || fallback.postal_code,
  });

const isValidAddress = (address = {}) => {
  if (
    !address.name ||
    !address.phone ||
    !address.region ||
    !address.province ||
    !address.city ||
    !address.barangay ||
    !address.street ||
    !address.postalCode
  ) return false;
  if (!isValidPhMobile(address.phone)) return false;
  if (validatePostalCodeForAddress(address)) return false;
  return true;
};

const getAddressValidationMessage = (address = {}) => {
  if (!address.name) return "recipient name is missing";
  if (!address.phone) return "phone number is missing";
  if (!isValidPhMobile(address.phone)) {
    return "phone number must be a valid Philippine mobile number";
  }
  if (!address.street) return "street or full address is missing";
  if (!address.region) return "region is missing";
  if (!address.province) return "province is missing";
  if (!address.city) return "city or municipality is missing";
  if (!address.barangay) return "barangay is missing";
  if (!address.postalCode) return "ZIP code is missing";
  const postalCodeError = validatePostalCodeForAddress(address);
  if (postalCodeError) return postalCodeError.toLowerCase();
  return "";
};

const ensureOrderAddress = (address = {}, user = {}) => {
  const normalized = normalizeAddress(address);
  const customerName =
    user.name || `${user.name_first || ""} ${user.name_last || ""}`.trim();
  return {
    ...normalized,
    name: normalized.name || customerName || user.email || "Customer",
    phone: resolveDeliveryPhone(normalized.phone, user.phone),
    street: normalized.street || String(user.address || "").trim(),
    barangay: normalized.barangay || "",
    city: normalized.city || "",
    province: normalized.province || "",
    region: normalized.region || "",
    postalCode: normalized.postalCode || "",
  };
};

const withOptionalSession = (query, session = null) =>
  session ? query.session(session) : query;

const resolveProductForOrderItem = async (item, session = null) => {
  const candidateIds = [
    item.productId,
    item.product_id,
    item._id,
    item.id,
  ]
    .map((value) => String(value || "").trim())
    .filter(Boolean);

  for (const productId of candidateIds) {
    if (!mongoose.Types.ObjectId.isValid(productId)) continue;
    const byId = await withOptionalSession(Product.findById(productId), session);
    if (byId) return byId;
  }

  const candidateSkus = [item.sku, item.model]
    .map((value) => String(value || "").trim())
    .filter(Boolean);

  for (const sku of candidateSkus) {
    const bySku = await withOptionalSession(
      Product.findOne({ sku: new RegExp(`^${sku.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") }),
      session,
    );
    if (bySku) return bySku;
  }

  const name = String(item.name || "").trim();
  const specs = String(item.specs || "").trim();
  if (name && specs) {
    const byNameAndSpecs = await withOptionalSession(
      Product.findOne({
        name: new RegExp(`^${name.replace(/\s*AC\s*$/i, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*(AC)?$`, "i"),
        specs: new RegExp(`^${specs.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i"),
      }),
      session,
    );
    if (byNameAndSpecs) return byNameAndSpecs;
  }

  return null;
};

const randomSerialToken = () =>
  Math.random().toString(36).slice(2, 8).toUpperCase();

const buildSerialNumber = (product) => {
  const skuPart = String(product?.sku || "AC")
    .replace(/[^a-z0-9]/gi, "")
    .slice(0, 8)
    .toUpperCase();
  const timePart = Date.now().toString(36).toUpperCase();
  return `CAACT-${skuPart || "AC"}-${timePart}-${randomSerialToken()}`;
};

const buildQrUnitId = () => `QRU-${crypto.randomUUID().replace(/-/g, "").slice(0, 18).toUpperCase()}`;

const buildSerialQrCode = (product, serialNumber, qrUnitId = "") =>
  [
    qrUnitId ? `QR_UNIT:${qrUnitId}` : `AC_UNIT:${serialNumber}`,
    `PRODUCT:${product?._id || product?.id || ""}`,
    `SKU:${product?.sku || ""}`,
  ].join("|");

const generateUniqueSerialNumber = async (product, seen, session = null) => {
  for (let attempt = 0; attempt < 25; attempt += 1) {
    const serialNumber = buildSerialNumber(product);
    if (seen.has(serialNumber)) continue;
    const exists = await withOptionalSession(
      Product.exists({
        "serialUnits.serialNumber": serialNumber,
      }),
      session,
    );
    if (!exists) {
      seen.add(serialNumber);
      return serialNumber;
    }
  }
  throw new Error("Unable to generate a unique serial number");
};

const ensureAvailableSerialUnits = async (
  product,
  branch,
  quantityNeeded,
  session = null,
) => {
  if (!Array.isArray(product.serialUnits)) {
    product.serialUnits = [];
  }

  const matchesBranch = (unit) => !branch || !unit.branch || unit.branch === branch;
  const available = product.serialUnits.filter(
    (unit) => unit.status === "available" && matchesBranch(unit),
  );
  const missing = Math.max(0, Number(quantityNeeded || 0) - available.length);
  if (missing <= 0) return false;

  const seen = new Set(
    product.serialUnits
      .map((unit) => String(unit.serialNumber || "").trim())
      .filter(Boolean),
  );

  for (let index = 0; index < missing; index += 1) {
    const serialNumber = await generateUniqueSerialNumber(product, seen, session);
    const qrUnitId = buildQrUnitId();
    product.serialUnits.push({
      serialNumber,
      qrUnitId,
      qrCode: buildSerialQrCode(product, serialNumber, qrUnitId),
      branch,
      status: "available",
    });
  }

  return true;
};

const reserveSerialUnitsForOrder = async (
  product,
  branch,
  quantityNeeded,
  orderCode,
  session = null,
) => {
  const addedUnits = await ensureAvailableSerialUnits(
    product,
    branch,
    quantityNeeded,
    session,
  );
  if (addedUnits) {
    await (session ? product.save({ session }) : product.save());
  }

  const reservedAt = new Date();
  const reserved = [];
  const matchesBranch = (unit) => !branch || !unit.branch || unit.branch === branch;
  const candidateSerials = (product.serialUnits || [])
    .filter((unit) => unit.status === "available" && matchesBranch(unit))
    .map((unit) => ({
      serialNumber: String(unit.serialNumber || "").trim(),
      qrCode: String(unit.qrCode || "").trim() || buildSerialQrCode(product, unit.serialNumber),
    }))
    .filter((unit) => unit.serialNumber);

  for (const candidate of candidateSerials) {
    if (reserved.length >= quantityNeeded) break;

    const updateResult = await withOptionalSession(
      Product.updateOne(
        {
          _id: product._id,
          serialUnits: {
            $elemMatch: {
              serialNumber: candidate.serialNumber,
              status: "available",
            },
          },
        },
        {
          $set: {
            "serialUnits.$.status": "assigned",
            "serialUnits.$.assignedOrderCode": orderCode,
            "serialUnits.$.assignedAt": reservedAt,
            "serialUnits.$.registeredAt": null,
            "serialUnits.$.qrCode": candidate.qrCode,
          },
        },
      ),
      session,
    );
    if (!updateResult.modifiedCount) continue;

    reserved.push({
      serialNumber: candidate.serialNumber,
      qrCode: candidate.qrCode,
    });
  }

  if (reserved.length < quantityNeeded) {
    throw new HttpError(
      409,
      `Insufficient serial-numbered stock for ${product.name}.`,
    );
  }

  return reserved;
};

const releaseReservedSerialUnits = async (productId, serialNumbers = [], session = null) => {
  const cleanSerials = serialNumbers
    .map((serial) => String(serial || "").trim())
    .filter(Boolean);
  if (cleanSerials.length === 0) return;

  await withOptionalSession(
    Product.updateOne(
      { _id: productId },
      {
        $set: {
          "serialUnits.$[unit].status": "available",
          "serialUnits.$[unit].assignedOrderId": "",
          "serialUnits.$[unit].assignedOrderCode": "",
          "serialUnits.$[unit].assignedAt": null,
          "serialUnits.$[unit].registeredAt": null,
        },
      },
      {
        arrayFilters: [{ "unit.serialNumber": { $in: cleanSerials } }],
      },
    ),
    session,
  );
};

const decrementProductStockForOrder = async (
  product,
  branch,
  quantityNeeded,
  hasBranchSnapshot,
  session = null,
) => {
  const productId = product?._id;
  if (!productId || !branch || quantityNeeded < 1) {
    throw new HttpError(409, "Unable to reserve product stock.");
  }

  const branchStockPath = `branchStock.${branch}`;
  const query = hasBranchSnapshot
    ? {
        _id: productId,
        isActive: { $ne: false },
        [branchStockPath]: { $gte: quantityNeeded },
      }
    : {
        _id: productId,
        isActive: { $ne: false },
        stock: { $gte: quantityNeeded },
      };
  const inc = hasBranchSnapshot
    ? {
        stock: -quantityNeeded,
        [branchStockPath]: -quantityNeeded,
      }
    : {
        stock: -quantityNeeded,
      };

  const updateResult = await withOptionalSession(
    Product.updateOne(query, { $inc: inc }),
    session,
  );
  if (!updateResult.modifiedCount) {
    const latestProduct = await withOptionalSession(
      Product.findById(productId).select("branchStock stock"),
      session,
    );
    const latestBranchStock = hasBranchSnapshot
      ? Number(latestProduct?.branchStock?.get(branch) || 0)
      : Number(latestProduct?.stock || 0);
    throw new HttpError(
      409,
      latestBranchStock <= 0
        ? "This branch currently has no stock of this item"
        : `Stock changed while reserving ${product.name}. Please try again.`,
    );
  }

  const updatedProduct = await withOptionalSession(
    Product.findById(productId).select("name stock branchStock threshold"),
    session,
  );
  const remainingBranchStock = hasBranchSnapshot
    ? Number(updatedProduct?.branchStock?.get(branch) || 0)
    : Number(updatedProduct?.stock || 0);
  const lowStockThreshold = Math.max(1, Number(updatedProduct?.threshold || 5));
  if (remainingBranchStock > lowStockThreshold) return;

  try {
    const isOutOfStock = remainingBranchStock <= 0;
    const title = isOutOfStock ? "Out of stock" : "Low stock";
    const message = isOutOfStock
      ? `${product.name} is now out of stock${branch ? ` at ${branch}` : ""}. SuperAdmin action is required.`
      : `${product.name} has ${remainingBranchStock} unit(s) remaining${branch ? ` at ${branch}` : ""}. Reorder before it runs out.`;
    await notifyOperationalStaff({
      branch,
      title,
      message,
      type: "inventory",
      category: "stock",
      severity: isOutOfStock ? "critical" : "warning",
      targetId: String(productId),
      targetType: "inventory",
      dedupeKey: `${isOutOfStock ? "out-of-stock" : "low-stock"}:${productId}:${branch}`,
    });
  } catch (error) {
    console.error("Failed to create zero-stock notifications:", error);
  }
};

const restoreReservedProductStock = async (
  productId,
  branch,
  quantity,
  hasBranchSnapshot,
  session = null,
) => {
  if (!productId || !branch || Number(quantity) < 1) return;
  const increment = hasBranchSnapshot
    ? { stock: Number(quantity), [`branchStock.${branch}`]: Number(quantity) }
    : { stock: Number(quantity) };
  await withOptionalSession(Product.updateOne({ _id: productId }, { $inc: increment }), session);
};

const lifecycleActions = {
  approve: {
    from: ["to_pay"],
    to: "to_deliver",
    status: "paid",
    deliveryStatus: "preparing",
    title: "Order approved",
    message: (orderCode) =>
      `Your order ${orderCode} was approved. Your order is now in TO DELIVER stage.`,
  },
  dispatch: {
    from: ["to_deliver", "to_dispatch"],
    to: "to_dispatch",
    status: "paid",
    deliveryStatus: "dispatched",
    title: "Order dispatched",
    message: (orderCode) =>
      `Your order ${orderCode} has been dispatched. Installation starts only after the technician checks in and confirms someone is available.`,
  },
  complete: {
    from: ["to_install"],
    to: "complete",
    status: "paid",
    deliveryStatus: "completed",
    title: "Order completed",
    message: (orderCode) =>
      `Your order ${orderCode} has been completed. Thank you for choosing AeroPulse.`,
  },
  cancel: {
    from: ["to_pay", "to_deliver", "to_dispatch", "for_rescheduling"],
    to: "cancelled",
    status: "cancelled",
    deliveryStatus: "cancelled",
    title: "Order cancelled",
    message: (orderCode) =>
      `Your order ${orderCode} has been cancelled. Please contact support if you need assistance.`,
  },
};

const restoreStockForCancelledOrder = async (order, session = null) => {
  const items = Array.isArray(order?.items) ? order.items : [];
  await Promise.all(
    items.map(async (item) => {
      const quantity = Number(item.quantity || 0);
      const branch = String(item.sourceBranch || order.stockSourceBranch || "").trim();
      if (quantity < 1 || !branch) return;

      const productId = String(item.productId || "").trim();
      const serialNumbers = collectItemSerialNumbers(item);
      const query = mongoose.Types.ObjectId.isValid(productId)
        ? { _id: productId }
        : serialNumbers.length > 0
          ? { "serialUnits.serialNumber": { $in: serialNumbers } }
          : null;
      if (!query) return;

      await withOptionalSession(
        Product.updateOne(query, {
          $inc: {
            stock: quantity,
            [`branchStock.${branch}`]: quantity,
          },
        }),
        session,
      );
    }),
  );
};

const releaseOrderInventoryOnce = async (order, reason = "") => {
  if (
    !order ||
    order.stockReservationStatus === "released" ||
    order.stockReservationStatus === "consumed" ||
    order.stockReleasedAt ||
    order.workflowStatus === "complete"
  ) {
    return false;
  }

  // Legacy COD orders created before checkout-time reservation may still be
  // pending. Release those without incrementing inventory that was never
  // deducted; all new orders are reserved during checkout.
  if (order.stockReservationStatus !== "pending") {
    await restoreStockForCancelledOrder(order);
  }
  await updateSerialUnitsForOrder(order, "cancelled");
  order.stockReservationStatus = "released";
  order.stockReleasedAt = new Date();
  if (reason && !order.cancellationReason) order.cancellationReason = reason;
  return true;
};

const reReserveReleasedOrderInventory = async (order) => {
  if (!order || !["pending", "released"].includes(order.stockReservationStatus)) return;

  const completedReservations = [];
  try {
    const reservationItems = (order.items || []).map((item) => {
      const quantity = Number(item.quantity || 0);
      const productId = String(item.productId || "").trim();
      const branch = String(item.sourceBranch || order.stockSourceBranch || "").trim();
      if (quantity < 1 || !mongoose.Types.ObjectId.isValid(productId) || !branch) {
        throw new HttpError(409, "This order no longer has a valid inventory reservation.");
      }

      return { item, quantity, productId, branch };
    });
    const productQuery = Product.find({
      _id: { $in: reservationItems.map(({ productId }) => productId) },
    });
    const products = await withOptionalSession(productQuery, null);
    const productsById = new Map(
      products.map((product) => [String(product._id), product]),
    );

    for (const { item, quantity, productId, branch } of reservationItems) {
      const product = productsById.get(productId);
      if (!product) throw new HttpError(409, `Product ${item.name || productId} is no longer available.`);
      const hasBranchSnapshot = Boolean(product.branchStock?.has?.(branch));
      const branchStock = Number(product.branchStock?.get?.(branch) || 0);
      if (!hasBranchSnapshot || branchStock <= 0) {
        throw new HttpError(409, "This branch currently has no stock of this item");
      }
      const reservedUnits = await reserveSerialUnitsForOrder(
        product,
        branch,
        quantity,
        order.orderCode,
      );
      const serialNumbers = reservedUnits.map((unit) => unit.serialNumber);
      try {
        await decrementProductStockForOrder(
          product,
          branch,
          quantity,
          hasBranchSnapshot,
        );
      } catch (error) {
        await releaseReservedSerialUnits(product._id, serialNumbers);
        throw error;
      }

      // The products were loaded in one batch. Keep this in-memory document in
      // step with the guarded database updates so a legacy order containing
      // the same product more than once cannot reuse a serial or stale stock.
      const reservedSerials = new Set(serialNumbers);
      for (const serialUnit of product.serialUnits || []) {
        if (reservedSerials.has(String(serialUnit.serialNumber || "").trim())) {
          serialUnit.status = "assigned";
          serialUnit.assignedOrderCode = order.orderCode;
        }
      }
      product.stock = Math.max(0, Number(product.stock || 0) - quantity);
      if (hasBranchSnapshot) {
        product.branchStock.set(
          branch,
          Math.max(0, Number(product.branchStock.get(branch) || 0) - quantity),
        );
      }

      completedReservations.push({ productId, branch, quantity, hasBranchSnapshot, serialNumbers });
      item.serialNumbers = serialNumbers;
      item.serialUnits = reservedUnits;
    }

    order.stockReservationStatus = "reserved";
    order.stockReleasedAt = null;
    await order.save();
  } catch (error) {
    await Promise.allSettled(
      completedReservations.reverse().map(async (reservation) => {
        await restoreReservedProductStock(
          reservation.productId,
          reservation.branch,
          reservation.quantity,
          reservation.hasBranchSnapshot,
        );
        await releaseReservedSerialUnits(
          reservation.productId,
          reservation.serialNumbers,
        );
      }),
    );
    throw error;
  }
};

const rollbackUnpaidOnlineOrder = async (order) => {
  if (!order || !isOnlinePaymentMethod(order.paymentMethod)) return;

  try {
    await releaseOrderInventoryOnce(order, "Online payment checkout could not be started.");
    order.workflowStatus = "cancelled";
    order.status = "cancelled";
    order.paymentStatus = "failed";
    await order.save();
  } catch (rollbackError) {
    console.error("Unable to roll back unpaid online order:", rollbackError);
  }
};

const updateSerialUnitsForOrder = async (order, nextStatus) => {
  const serialNumbers = (order.items || []).flatMap((item) =>
    collectItemSerialNumbers(item),
  );
  if (serialNumbers.length === 0) return;

  const products = await Product.find({
    "serialUnits.serialNumber": { $in: serialNumbers },
  });
  const now = new Date();

  await Promise.all(
    products.map(async (product) => {
      let changed = false;
      for (const unit of product.serialUnits || []) {
        if (!serialNumbers.includes(unit.serialNumber)) continue;

        if (nextStatus === "complete") {
          unit.status = "sold";
          unit.registeredAt = unit.registeredAt || now;
        } else if (nextStatus === "cancelled") {
          unit.status = "available";
          unit.assignedOrderId = "";
          unit.assignedOrderCode = "";
          unit.assignedAt = null;
          unit.registeredAt = null;
        } else {
          unit.status = "assigned";
          unit.assignedOrderId = String(order._id || order.id || "");
          unit.assignedOrderCode = order.orderCode;
          unit.assignedAt = unit.assignedAt || now;
        }
        changed = true;
      }

      if (changed) {
        await product.save();
      }
    }),
  );
};

const collectItemSerialNumbers = (item = {}) => {
  const fromNumbers = Array.isArray(item.serialNumbers)
    ? item.serialNumbers
    : [];
  const fromUnits = Array.isArray(item.serialUnits)
    ? item.serialUnits.map((unit) => unit?.serialNumber)
    : [];

  return Array.from(
    new Set(
      [...fromNumbers, ...fromUnits]
        .map((serial) => String(serial || "").trim())
        .filter(Boolean),
    ),
  );
};

const orderToResponse = (order) => {
  const response = typeof order?.toJSON === "function"
    ? order.toJSON()
    : { ...(order || {}) };
  if (!response.id && response._id) response.id = String(response._id);
  delete response._id;
  delete response.__v;
  response.paymentStatus = resolveOrderPaymentStatus(response);
  if (response.receipt) response.receipt = { ...response.receipt, paymentStatus: response.paymentStatus };
  if (["paymongo", "xendit"].includes(String(response.paymentProvider || "").toLowerCase()) && response.workflowStatus === "to_pay" && ["pending", "failed", "cancelled", "expired"].includes(response.paymentStatus)) {
    const expiresAt = response.paymentProvider === "xendit"
      ? (response.xendit?.expiresAt ? new Date(response.xendit.expiresAt) : null)
      : checkoutExpiryAt(response);
    const isProcessing = response.paymentProvider === "xendit"
      ? String(response.xendit?.status || "").toLowerCase() === "processing"
      : checkoutHasPaymentInFlight(response.paymongo?.raw);
    if (isProcessing) response.paymentCheckoutState = "processing";
    else if (expiresAt && expiresAt <= new Date()) {
      response.paymentCheckoutState = "expiring";
    }
  }
  return {
    ...response,
    workflowLabel: workflowLabel(response.workflowStatus, response.deliveryStatus),
  };
};

const isOnlinePaymentMethod = (paymentMethod = "") =>
  ["gcash", "credit", "card", "maya", "paymaya", "online"].includes(
    String(paymentMethod || "").toLowerCase(),
  );

const configuredPaymentProvider = () => {
  const provider = String(env.paymentProvider || process.env.PAYMENT_PROVIDER || "paymongo").trim().toLowerCase();
  if (!["paymongo", "xendit"].includes(provider)) {
    throw new HttpError(500, "PAYMENT_PROVIDER must be set to paymongo or xendit.");
  }
  return provider;
};

const checkoutUrlForOrder = (order = {}) =>
  String((String(order.paymentProvider || "").toLowerCase() === "xendit"
    ? order.xendit?.checkoutUrl
    : order.paymongo?.checkoutUrl) || "").trim();

const checkoutSessionIdForOrder = (order = {}) =>
  String((String(order.paymentProvider || "").toLowerCase() === "xendit"
    ? order.xendit?.paymentSessionId
    : order.paymongo?.checkoutSessionId) || "").trim();

// An invoice is a completed transaction record, not a record of every
// checkout attempt. Keeping this rule in the API makes Mobile and Web show
// the same primary receipt and hides legacy pending/failed attempt tickets.
const hasPrimaryReceipt = (order = {}) => {
  const isOnline =
    isOnlinePaymentMethod(order.paymentMethod) ||
    ["paymongo", "xendit"].includes(String(order.paymentProvider || "").toLowerCase());
  return isOnline
    ? String(order.paymentStatus || "").toLowerCase() === "paid"
    : Boolean(String(order.receipt?.receiptNumber || "").trim());
};

const primaryReceiptNumber = (order = {}) => {
  const existing = String(order.receipt?.receiptNumber || "").trim();
  return existing || `RCP-${String(order.orderCode || order.id || "").trim()}`;
};

const getPaymongoRuntimeStatus = () => {
  const configuredMode = String(env.paymongoMode || process.env.PAYMONGO_MODE || "").trim().toLowerCase();
  const keyPrefix = String(env.paymongoSecretKey || "").startsWith("sk_live_")
    ? "live"
    : String(env.paymongoSecretKey || "").startsWith("sk_test_")
      ? "test"
      : "";
  return {
    provider: "paymongo",
    configured: isPaymongoConfigured(),
    mode: configuredMode || keyPrefix || "unknown",
    keyType: keyPrefix || "unknown",
    returnBaseUrl: String(
      process.env.PAYMONGO_RETURN_BASE_URL ||
        process.env.BACKEND_PUBLIC_URL ||
        env.backendPublicUrl ||
        "",
    ),
  };
};

const normalizePaymentReturnTarget = (value = "") => {
  const target = String(value || "").trim().toLowerCase();
  return ["mobile", "app", "native"].includes(target) ? "mobile" : "web";
};

const mobileDeepLinkForOrder = (orderId, paymentState) => {
  const scheme = String(process.env.MOBILE_URL_SCHEME || "coldair")
    .replace(/:\/?\/?$/, "")
    .trim() || "coldair";
  return `${scheme}://customer/order-confirmation/${encodeURIComponent(orderId)}?payment=${encodeURIComponent(paymentState)}`;
};

const buildRequestBaseUrl = (req) => {
  const configured =
    process.env.PAYMONGO_RETURN_BASE_URL ||
    process.env.BACKEND_PUBLIC_URL ||
    "";
  if (configured) return String(configured).replace(/\/+$/, "");

  const host = req?.get?.("x-forwarded-host") || req?.get?.("host") || "";
  if (!host) return envFrontendUrl();
  const proto = req?.get?.("x-forwarded-proto") || req?.protocol || "http";
  return `${proto}://${host}`.replace(/\/+$/, "");
};

const buildPaymentReturnUrls = (order, options = {}) => {
  const orderId = String(order._id || order.id || "");
  const target = normalizePaymentReturnTarget(options.returnTarget);
  if (target === "mobile") {
    const returnBaseUrl = buildRequestBaseUrl(options.req);
    const providerPath = String(order.paymentProvider || "").toLowerCase() === "xendit"
      ? "xendit"
      : "paymongo";
    const returnPath = `/api/orders/${encodeURIComponent(orderId)}/${providerPath}/return`;
    return {
      successUrl: `${returnBaseUrl}${returnPath}?payment=success&target=mobile`,
      cancelUrl: `${returnBaseUrl}${returnPath}?payment=cancelled&target=mobile`,
    };
  }

  return {
    successUrl: `${envFrontendUrl()}/order-confirmation/${encodeURIComponent(orderId)}?payment=success`,
    cancelUrl: `${envFrontendUrl()}/order-confirmation/${encodeURIComponent(orderId)}?payment=cancelled`,
  };
};

const envFrontendUrl = () =>
  String(process.env.FRONTEND_URL || "http://localhost:3000").replace(/\/+$/, "");

const attachPaymongoCheckout = async (order, options = {}) => {
  if (!isOnlinePaymentMethod(order.paymentMethod)) return null;
  if (!isPaymongoConfigured()) {
    throw new HttpError(
      500,
      getPaymongoConfigurationError() || "PayMongo secret key is not configured on the backend.",
    );
  }

  const { successUrl, cancelUrl } = buildPaymentReturnUrls(order, options);
  const checkout = await createCheckoutSession({
    order,
    customer: options.req?.authUser,
    successUrl,
    cancelUrl,
  });

  order.paymentProvider = "paymongo";
  order.paymentStatus = "pending";
  const paymongo = {
    ...(order.paymongo?.toObject?.() || order.paymongo || {}),
    checkoutSessionId: checkout.id,
    checkoutUrl: checkout.checkoutUrl,
    checkoutExpiresAt: (() => {
      const createdAt = Number(checkout.raw?.data?.attributes?.created_at);
      const createdAtMs = Number.isFinite(createdAt) && createdAt > 0 ? createdAt * 1000 : Date.now();
      return new Date(createdAtMs + PAYMONGO_CHECKOUT_TIMEOUT_MS);
    })(),
    lastExpirationCheckAt: null,
    paymentIntentId: "",
    paymentId: "",
    referenceNumber: order.orderCode,
    returnTarget: normalizePaymentReturnTarget(options.returnTarget),
    successUrl,
    cancelUrl,
    status: checkout.status,
    raw: checkout.raw,
    retryInProgress: false,
    retryStartedAt: null,
  };
  if (
    String(order.paymentMethod || "").toLowerCase() === "gcash" &&
    !options.paymentAttemptAlreadyCounted
  ) {
    paymongo.retryAttempts = Math.max(
      1,
      gcashPaymentAttemptCount(order) + 1,
    );
  }
  order.paymongo = paymongo;
  await order.save();

  return checkout;
};

const attachXenditCheckout = async (order, options = {}) => {
  if (!isOnlinePaymentMethod(order.paymentMethod)) return null;
  if (!isXenditConfigured()) {
    throw new HttpError(500, getXenditConfigurationError() || "Xendit test credentials are not fully configured on the backend.");
  }
  const { successUrl, cancelUrl } = buildPaymentReturnUrls(order, options);
  const session = await createPaymentSession({ order, successUrl, cancelUrl });
  const expiresAt = session.expiresAt ? new Date(session.expiresAt) : new Date(Date.now() + PAYMONGO_CHECKOUT_TIMEOUT_MS);
  order.paymentProvider = "xendit";
  order.paymentStatus = "pending";
  order.xendit = {
    ...(order.xendit?.toObject?.() || order.xendit || {}),
    paymentSessionId: session.id,
    checkoutUrl: session.checkoutUrl,
    expiresAt: Number.isNaN(expiresAt.getTime()) ? new Date(Date.now() + PAYMONGO_CHECKOUT_TIMEOUT_MS) : expiresAt,
    status: session.status,
    raw: session.raw,
    lastEventType: "",
    lastEventKey: "",
    retryInProgress: false,
    retryStartedAt: null,
    retryAttempts: Math.max(1, Number(order.xendit?.retryAttempts || 0) + (options.retry ? 1 : 0)),
  };
  await order.save();
  return session;
};

const collectPaymongoIdentifiers = (value, result = {}) => {
  if (!value || typeof value !== "object") return result;
  if (Array.isArray(value)) {
    value.forEach((item) => collectPaymongoIdentifiers(item, result));
    return result;
  }

  Object.entries(value).forEach(([key, raw]) => {
    const normalizedKey = String(key || "").toLowerCase();
    if (raw && typeof raw === "object") {
      collectPaymongoIdentifiers(raw, result);
      return;
    }

    const text = String(raw || "").trim();
    if (!text) return;
    if (normalizedKey === "order_id") result.orderId = result.orderId || text;
    if (normalizedKey === "order_code") result.orderCode = result.orderCode || text;
    if (normalizedKey === "reference_number" || normalizedKey === "reference") {
      result.orderCode = result.orderCode || text;
    }
    if (normalizedKey === "checkout_session_id" || normalizedKey === "checkout_session") {
      result.checkoutSessionId = result.checkoutSessionId || text;
    }
    if (normalizedKey === "payment_intent_id" || normalizedKey === "payment_intent") {
      result.paymentIntentId = result.paymentIntentId || text;
    }
    if (normalizedKey === "payment_id" || normalizedKey === "payment") {
      result.paymentId = result.paymentId || text;
    }
  });

  return result;
};

const extractPaymongoEvent = (payload = {}) => {
  const deliveryEvent = payload.event_type === "send.webhook" ? payload.data : null;
  const eventType = String(deliveryEvent?.type || payload?.data?.attributes?.type || payload?.type || "").trim();
  const resource = deliveryEvent?.data || payload?.data?.attributes?.data || payload?.data || {};
  const resourceId = String(resource?.id || "").trim();
  const resourceType = String(resource?.type || "").trim();
  const attributes = resource?.attributes || {};
  const metadata = attributes.metadata || {};
  const paidPayment = Array.isArray(attributes.payments) ? attributes.payments.find((payment) =>
    ["paid", "succeeded"].includes(String(payment?.attributes?.status || payment?.status || "").toLowerCase()),
  ) : null;
  const paymentIntent =
    attributes.payment_intent ||
    attributes.payment_intent_id ||
    attributes.payment_intent_id ||
    "";
  const checkoutSession =
    attributes.checkout_session ||
    attributes.checkout_session_id ||
    metadata.checkout_session_id ||
    "";
  const identifiers = collectPaymongoIdentifiers(payload);

  return {
    eventType,
    resourceId,
    resourceType,
    attributes,
    metadata,
    paymentId: resourceType === "payment" ? resourceId : String(attributes.payment_id || paidPayment?.id || identifiers.paymentId || ""),
    paymentIntentId:
      typeof paymentIntent === "string"
        ? paymentIntent || identifiers.paymentIntentId || ""
        : String(paymentIntent?.id || identifiers.paymentIntentId || ""),
    checkoutSessionId:
      resourceType === "checkout_session" ? resourceId : typeof checkoutSession === "string"
        ? checkoutSession || identifiers.checkoutSessionId || ""
        : String(checkoutSession?.id || identifiers.checkoutSessionId || ""),
    orderId: String(metadata.order_id || attributes.order_id || identifiers.orderId || "").trim(),
    orderCode: String(
      metadata.order_code ||
        attributes.reference_number ||
        attributes.reference ||
        identifiers.orderCode ||
        "",
    ).trim(),
  };
};

const findOrderForPaymongoEvent = async (event) => {
  const conditions = [];
  if (mongoose.Types.ObjectId.isValid(event.orderId)) conditions.push({ _id: event.orderId });
  if (event.orderCode) conditions.push({ orderCode: event.orderCode });
  if (event.paymentId) conditions.push({ "paymongo.paymentId": event.paymentId });
  if (event.paymentIntentId) conditions.push({ "paymongo.paymentIntentId": event.paymentIntentId });
  if (event.checkoutSessionId) conditions.push({ "paymongo.checkoutSessionId": event.checkoutSessionId });
  if (conditions.length === 0) return null;
  return Order.findOne({ $or: conditions });
};

const parsePaymongoSignature = (header = "") =>
  String(header || "")
    .split(",")
    .map((part) => part.trim().split("="))
    .filter(([key, value]) => key && value)
    .reduce((result, [key, value]) => {
      result[String(key).trim().toLowerCase()] = String(value).trim();
      return result;
    }, {});

const verifyPaymongoWebhookSignature = (req) => {
  const secret = String(env.paymongoWebhookSecret || process.env.PAYMONGO_WEBHOOK_SECRET || "").trim();
  if (!secret) {
    throw new HttpError(503, "PayMongo webhook secret is not configured on the backend.");
  }

  const signatureHeader =
    req.get?.("Paymongo-Signature") ||
    req.headers?.["paymongo-signature"] ||
    req.headers?.["x-paymongo-signature"] ||
    "";
  const signature = parsePaymongoSignature(signatureHeader);
  const timestamp = Number(signature.t);
  const rawBody = Buffer.isBuffer(req.rawBody)
    ? req.rawBody
    : Buffer.from(JSON.stringify(req.body || {}));
  const maxAgeSeconds = 5 * 60;

  if (!Number.isFinite(timestamp) || timestamp <= 0) {
    throw new HttpError(401, "Invalid PayMongo webhook signature.");
  }
  if (Math.abs(Math.floor(Date.now() / 1000) - timestamp) > maxAgeSeconds) {
    throw new HttpError(401, "Expired PayMongo webhook signature.");
  }

  const expected = crypto
    .createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody.toString("utf8")}`)
    .digest("hex");
  const configuredMode = String(env.paymongoMode || process.env.PAYMONGO_MODE || "").toLowerCase();
  const liveMode = configuredMode === "live" || configuredMode === "production";
  const provided = String((liveMode ? signature.li : signature.te) || signature.li || signature.te || "")
    .replace(/^sha256=/i, "")
    .trim()
    .toLowerCase();
  const expectedBuffer = Buffer.from(expected, "utf8");
  const providedBuffer = Buffer.from(provided, "utf8");
  if (
    expectedBuffer.length !== providedBuffer.length ||
    !crypto.timingSafeEqual(expectedBuffer, providedBuffer)
  ) {
    throw new HttpError(401, "Invalid PayMongo webhook signature.");
  }
  return true;
};

const extractMoneyAndCurrency = (value = {}) => {
  const attributes =
    value?.data?.attributes || value?.attributes || value || {};
  const paidPayment = Array.isArray(attributes.payments) ? attributes.payments.find((payment) =>
    ["paid", "succeeded"].includes(String(payment?.attributes?.status || payment?.status || "").toLowerCase()),
  ) : null;
  const payment = paidPayment || attributes.payment;
  const firstAttempt = attributes.payments?.[0]?.attributes;
  const intent = attributes.payment_intent?.attributes || {};
  const amountCandidates = [
    payment?.attributes?.amount,
    intent.amount,
    attributes.amount_total,
    attributes.amount,
    attributes.total_amount,
    firstAttempt?.amount,
  ];
  const amount = amountCandidates.find((candidate) => candidate != null && Number.isFinite(Number(candidate)));
  const currency = String(
    payment?.attributes?.currency ||
      intent.currency ||
      attributes.currency ||
      attributes.currency_code ||
      firstAttempt?.currency ||
      "",
  ).toUpperCase();
  return { amount: amount === undefined ? null : Number(amount), currency };
};

const assertPaymongoAmountMatchesOrder = (order, eventOrSession = {}) => {
  const { amount, currency } = extractMoneyAndCurrency(eventOrSession);
  if (currency && currency !== "PHP") {
    throw new HttpError(409, "PayMongo payment currency does not match the order currency.");
  }
  if (amount === null) return;
  const expectedCentavos = Math.round(Number(order.totalAmount || 0) * 100);
  if (Math.round(amount) !== expectedCentavos) {
    throw new HttpError(409, "PayMongo payment amount does not match the order total.");
  }
};

const orderDisplayName = (order = {}) => {
  const names = [...new Set((Array.isArray(order.items) ? order.items : [])
    .map((item) => String(item?.name || "").trim())
    .filter(Boolean))];
  if (!names.length) return "Cold Air ACT order";
  if (names.length === 1) return names[0];
  return `${names[0]} and ${names.length - 1} more item${names.length > 2 ? "s" : ""}`;
};

const sendConfirmedOnlinePaymentEmail = async (order) => {
  if (!canSendEmail()) return;
  try {
    const customer = await User.findById(order.customer).select("email").lean();
    if (!customer?.email) return;
    const orderName = orderDisplayName(order);
    const content = orderEmail({ order, title: "Payment confirmed", introduction: `Your payment for ${orderName} has been confirmed.`, paymentLine: "Paid online. Your branch will continue preparing the order and delivery.", isPaid: true });
    await sendEmail({
      to: customer.email,
      subject: `Payment Confirmed - ${order.orderCode}`,
      ...content,
    });
  } catch (emailError) {
    console.error("Failed to send confirmed payment email:", emailError);
  }
};

const applyPaymongoEventToOrder = async (order, event, rawPayload = {}) => {
  if (!order) return null;
  const eventType = String(event.eventType || "").toLowerCase();
  const eventKey = [
    eventType,
    event.resourceId || event.paymentId || event.paymentIntentId || event.checkoutSessionId || "",
  ]
    .map((value) => String(value || "").trim())
    .filter(Boolean)
    .join(":");
  const previousPaymongo = order.paymongo?.toObject?.() || order.paymongo || {};
  if (eventKey && previousPaymongo.lastEventKey === eventKey) {
    return order;
  }
  const isPaid =
    eventType === "payment.paid" ||
    eventType === "checkout_session.payment.paid" ||
    ["paid", "succeeded"].includes(
      String(event.attributes?.payment_status || "").toLowerCase(),
    ) ||
    String(event.attributes?.status || "").toLowerCase() === "paid" ||
    String(event.attributes?.status || "").toLowerCase() === "succeeded";
  const isFailed =
    eventType === "payment.failed" ||
    eventType === "checkout_session.expired" ||
    ["failed", "expired", "cancelled", "canceled"].includes(
      String(event.attributes?.status || "").toLowerCase(),
    );

  if (isPaid) {
    assertPaymongoAmountMatchesOrder(order, event);
  }

  // A failed callback from an earlier attempt can arrive after the customer
  // has opened a new checkout. Keep the newer pending session and its stock
  // reservation; a genuine late success is still processed above.
  if (isFailed && previousPaymongo.checkoutSessionId) {
    const matchesCurrentAttempt =
      (event.checkoutSessionId && String(event.checkoutSessionId) === String(previousPaymongo.checkoutSessionId)) ||
      (event.paymentId && previousPaymongo.paymentId && String(event.paymentId) === String(previousPaymongo.paymentId)) ||
      (event.paymentIntentId && previousPaymongo.paymentIntentId && String(event.paymentIntentId) === String(previousPaymongo.paymentIntentId));
    if (!matchesCurrentAttempt && (event.checkoutSessionId || Number(previousPaymongo.retryAttempts || 0) > 1)) {
      return order;
    }
  }

  order.paymentProvider = "paymongo";
  order.paymongo = {
    ...previousPaymongo,
    checkoutSessionId: event.checkoutSessionId || order.paymongo?.checkoutSessionId || "",
    paymentIntentId: event.paymentIntentId || order.paymongo?.paymentIntentId || "",
    paymentId: event.paymentId || order.paymongo?.paymentId || "",
    referenceNumber: event.orderCode || order.paymongo?.referenceNumber || order.orderCode,
    status: event.attributes?.status || order.paymongo?.status || "",
    lastEventType: event.eventType,
    lastEventKey: eventKey,
    raw: rawPayload,
  };

  if (isPaid) {
    // PayMongo may deliver both payment.paid and checkout_session.payment.paid.
    // Once the order is paid, do not issue a second receipt, reserve stock a
    // second time, or send duplicate customer notifications.
    const wasAlreadyPaid = String(order.paymentStatus || "").toLowerCase() === "paid";
    // A late payment callback can arrive after an earlier failed/expired
    // callback released the reservation. Re-reserve before approving so the
    // paid order cannot advance with missing stock or serial assignments.
    await reReserveReleasedOrderInventory(order);
    order.paymentStatus = "paid";
    order.status = "paid";
    order.paymongo.paidAt = order.paymongo.paidAt || new Date();
    if (wasAlreadyPaid) {
      // Older paid orders may predate deterministic receipt issuance. Repair
      // the missing primary receipt without issuing another one.
      if (!String(order.receipt?.receiptNumber || "").trim()) {
        order.receipt = {
          ...(order.receipt?.toObject?.() || order.receipt || {}),
          receiptNumber: primaryReceiptNumber(order),
          issuedAt: order.receipt?.issuedAt || new Date().toISOString(),
          paymentStatus: "paid",
          amountPaid: Number(order.totalAmount || 0),
        };
      }
      await order.save();
      return order;
    }
    order.receipt = {
      ...(order.receipt?.toObject?.() || order.receipt || {}),
      receiptNumber: primaryReceiptNumber(order),
      issuedAt: new Date().toISOString(),
      paymentMethod: order.paymentMethod,
      paymentProvider: "paymongo",
      paymentReference:
        event.paymentId ||
        event.paymentIntentId ||
        event.checkoutSessionId ||
        order.paymongo.referenceNumber ||
        "",
      paymentStatus: "paid",
      amountPaid: Number(order.totalAmount || 0),
      subtotalAmount: Number(order.subtotalAmount || 0),
      vatAmount: Number(order.vatAmount || 0),
      shippingFee: Number(order.shippingFee || 0),
      discountAmount: Number(order.discountAmount || 0),
    };
    if (order.workflowStatus === "to_pay") {
      await applyOrderLifecycleAction(order, "approve");
    } else {
      await order.save();
    }
    await createOrderNotification({
      customerId: order.customer,
      title: "Payment received",
      message: `Your payment for order ${order.orderCode} was received through PayMongo.`,
    });
    await createStaffOrderNotification({
      order,
      title: "Payment completed",
      message: `PayMongo confirmed payment for ${order.orderCode}. The order is ready for fulfilment.`,
    });
    await sendConfirmedOnlinePaymentEmail(order);
    return order;
  }

  if (isFailed) {
    // Do not let a delayed failure callback roll back an order that has
    // already been paid and moved beyond checkout. PayMongo can deliver
    // callbacks out of order, so the server's current lifecycle wins.
    if (String(order.paymentStatus || "").toLowerCase() === "paid") {
      await order.save();
      return order;
    }
    const eventStatus = String(event.attributes?.status || "").toLowerCase();
    const eventPaymentStatus = String(event.attributes?.payment_status || "").toLowerCase();
    const nextPaymentStatus =
      eventStatus === "expired" || eventPaymentStatus === "expired"
        ? "expired"
        : eventType.includes("cancel") ||
            ["cancelled", "canceled"].includes(eventStatus) ||
            ["cancelled", "canceled"].includes(eventPaymentStatus)
          ? "cancelled"
          : "failed";
    order.paymentStatus = nextPaymentStatus;
    await releaseOrderInventoryOnce(
      order,
      `PayMongo payment ${nextPaymentStatus}.`,
    );
    order.receipt = {
      ...(order.receipt?.toObject?.() || order.receipt || {}),
      paymentMethod: order.paymentMethod,
      paymentProvider: "paymongo",
      paymentReference:
        event.paymentId ||
        event.paymentIntentId ||
        event.checkoutSessionId ||
        order.paymongo.referenceNumber ||
        "",
      paymentStatus: nextPaymentStatus,
      amountPaid: 0,
      subtotalAmount: Number(order.subtotalAmount || 0),
      vatAmount: Number(order.vatAmount || 0),
      shippingFee: Number(order.shippingFee || 0),
      discountAmount: Number(order.discountAmount || 0),
    };
    await order.save();
    await createOrderNotification({
      customerId: order.customer,
      title: "Payment not completed",
      message: `Payment for order ${order.orderCode} was not completed. You may try paying again from your order details.`,
    });
    await createStaffOrderNotification({
      order,
      title: "Payment requires attention",
      message: `PayMongo marked payment for ${order.orderCode} as ${nextPaymentStatus}. Stock was released where applicable.`,
    });
    return order;
  }

  await order.save();
  return order;
};

const xenditSessionData = (value = {}) => value?.data && typeof value.data === "object" ? value.data : value;

const buildEventFromXenditSession = (session = {}, webhookEvent = {}) => {
  const data = xenditSessionData(session);
  const status = String(data.status || "").trim().toUpperCase();
  return {
    eventType: status === "COMPLETED"
      ? "payment_session.completed"
      : status === "EXPIRED"
        ? "payment_session.expired"
        : String(webhookEvent.event || webhookEvent.event_type || "payment_session.updated"),
    eventKey: String(webhookEvent.event_id || webhookEvent.id || "").trim(),
    sessionId: String(data.payment_session_id || data.id || webhookEvent.data?.payment_session_id || "").trim(),
    paymentId: String(data.payment_id || data.payment?.payment_id || data.payment?.id || "").trim(),
    referenceId: String(data.reference_id || webhookEvent.data?.reference_id || "").trim(),
    metadata: data.metadata || webhookEvent.data?.metadata || {},
    status,
    amount: data.amount,
    currency: String(data.currency || "").toUpperCase(),
  };
};

const findOrderForXenditEvent = async (event) => {
  const conditions = [];
  if (mongoose.Types.ObjectId.isValid(event.metadata?.order_id)) {
    conditions.push({ _id: event.metadata.order_id });
  }
  if (event.referenceId) conditions.push({ orderCode: event.referenceId });
  if (event.sessionId) conditions.push({ "xendit.paymentSessionId": event.sessionId });
  if (event.paymentId) conditions.push({ "xendit.paymentId": event.paymentId });
  return conditions.length ? Order.findOne({ $or: conditions }) : null;
};

const assertXenditPaymentMatchesOrder = (order, event) => {
  if (String(event.currency || "").toUpperCase() !== "PHP") {
    throw new HttpError(409, "Xendit payment currency does not match the order currency.");
  }
  const amount = Number(event.amount);
  if (!Number.isFinite(amount)) {
    throw new HttpError(409, "Xendit did not provide a verifiable payment amount.");
  }
  const expectedCentavos = Math.round(Number(order.totalAmount || 0) * 100);
  if (Math.round(amount * 100) !== expectedCentavos) {
    throw new HttpError(409, "Xendit payment amount does not match the order total.");
  }
};

const applyXenditEventToOrder = async (order, event, rawPayload = {}) => {
  if (!order || String(order.paymentProvider || "").toLowerCase() !== "xendit") return order;
  const currentSessionId = String(order.xendit?.paymentSessionId || "");
  if (!event.sessionId || !currentSessionId || event.sessionId !== currentSessionId) return order;
  if (event.referenceId && event.referenceId !== String(order.orderCode || "")) return order;
  if (event.metadata?.order_id && String(event.metadata.order_id) !== String(order._id)) return order;

  const eventType = String(event.eventType || "").toLowerCase();
  const status = String(event.status || "").toUpperCase();
  const isPaid = eventType === "payment_session.completed" || status === "COMPLETED";
  const isExpired = eventType === "payment_session.expired" || status === "EXPIRED";
  if (isPaid) assertXenditPaymentMatchesOrder(order, event);

  const previous = order.xendit?.toObject?.() || order.xendit || {};
  const eventKey = event.eventKey || `${eventType}:${event.sessionId}:${status}:${event.paymentId}`;
  if (previous.lastEventKey === eventKey && eventKey) return order;
  order.xendit = {
    ...previous,
    paymentSessionId: event.sessionId,
    paymentId: event.paymentId || previous.paymentId || "",
    status: status || previous.status || "",
    lastEventType: eventType,
    lastEventKey: eventKey,
    raw: rawPayload,
  };

  if (String(order.paymentStatus || "").toLowerCase() === "paid") {
    await order.save();
    return order;
  }

  if (isPaid) {
    await reReserveReleasedOrderInventory(order);
    order.paymentStatus = "paid";
    order.status = "paid";
    order.xendit.paidAt = order.xendit.paidAt || new Date();
    order.receipt = {
      ...(order.receipt?.toObject?.() || order.receipt || {}),
      receiptNumber: primaryReceiptNumber(order),
      issuedAt: new Date().toISOString(),
      paymentMethod: order.paymentMethod,
      paymentProvider: "xendit",
      paymentReference: event.paymentId || event.sessionId,
      paymentStatus: "paid",
      amountPaid: Number(order.totalAmount || 0),
      subtotalAmount: Number(order.subtotalAmount || 0),
      vatAmount: Number(order.vatAmount || 0),
      shippingFee: Number(order.shippingFee || 0),
      discountAmount: Number(order.discountAmount || 0),
    };
    if (order.workflowStatus === "to_pay") await applyOrderLifecycleAction(order, "approve");
    else await order.save();
    await createOrderNotification({
      customerId: order.customer,
      title: "Payment received",
      message: `Your payment for order ${order.orderCode} was received through Xendit.`,
    });
    await createStaffOrderNotification({
      order,
      title: "Payment completed",
      message: `Xendit confirmed payment for ${order.orderCode}. The order is ready for fulfilment.`,
    });
    await sendConfirmedOnlinePaymentEmail(order);
    return order;
  }

  if (isExpired) {
    order.paymentStatus = "expired";
    order.receipt = {
      ...(order.receipt?.toObject?.() || order.receipt || {}),
      paymentMethod: order.paymentMethod,
      paymentProvider: "xendit",
      paymentReference: event.sessionId,
      paymentStatus: "expired",
      amountPaid: 0,
      subtotalAmount: Number(order.subtotalAmount || 0),
      vatAmount: Number(order.vatAmount || 0),
      shippingFee: Number(order.shippingFee || 0),
      discountAmount: Number(order.discountAmount || 0),
    };
    await releaseOrderInventoryOnce(order, "Xendit payment session expired.");
    await order.save();
    await createOrderNotification({
      customerId: order.customer,
      title: "Payment link expired",
      message: `Payment for order ${order.orderCode} expired. You may try paying again from your order details.`,
    });
    await createStaffOrderNotification({
      order,
      title: "Payment requires attention",
      message: `Xendit payment for ${order.orderCode} expired. Stock was released where applicable.`,
    });
    return order;
  }

  await order.save();
  return order;
};

const checkoutSessionLooksPaid = (session = {}) => {
  const attributes = session?.data?.attributes || session?.attributes || {};
  const status = String(attributes.status || "").toLowerCase();
  const paymentStatus = String(attributes.payment_status || "").toLowerCase();
  const intentStatus = String(attributes.payment_intent?.attributes?.status || attributes.payment_intent?.status || "").toLowerCase();
  const payments = Array.isArray(attributes.payments) ? attributes.payments : [];
  return (
    ["paid", "succeeded"].includes(status) ||
    ["paid", "succeeded"].includes(paymentStatus) ||
    intentStatus === "succeeded" ||
    payments.some((payment) =>
      ["paid", "succeeded"].includes(
        String(payment?.attributes?.status || payment?.status || "").toLowerCase(),
      ),
    )
  );
};

const checkoutSessionLooksClosed = (session = {}) => {
  const attributes = session?.data?.attributes || session?.attributes || {};
  const status = String(attributes.status || "").toLowerCase();
  const paymentStatus = String(attributes.payment_status || "").toLowerCase();
  // A failed payment attempt does not close an active Checkout Session.
  if (status === "active") return false;
  return ["failed", "expired", "cancelled", "canceled"].includes(status) ||
    ["failed", "expired", "cancelled", "canceled"].includes(paymentStatus);
};

const buildEventFromCheckoutSession = (session = {}) => {
  const data = session?.data || {};
  const attributes = data.attributes || {};
  const metadata = attributes.metadata || {};
  const payments = Array.isArray(attributes.payments) ? attributes.payments : [];
  const paidPayment = payments.find((item) => ["paid", "succeeded"].includes(
    String(item?.attributes?.status || item?.status || "").toLowerCase(),
  ));
  const paid = checkoutSessionLooksPaid(session);
  const payment = paid ? paidPayment : payments[0];
  return {
    eventType: paid
      ? "checkout_session.payment.paid"
      : checkoutSessionLooksClosed(session)
        ? "checkout_session.expired"
        : "checkout_session.updated",
    resourceId: String(data.id || ""),
    resourceType: String(data.type || "checkout_session"),
    attributes,
    metadata,
    paymentId: String(payment?.id || payment?.attributes?.payment_id || ""),
    paymentIntentId: String(attributes.payment_intent?.id || attributes.payment_intent || ""),
    checkoutSessionId: String(data.id || ""),
    orderId: String(metadata.order_id || ""),
    orderCode: String(metadata.order_code || attributes.reference_number || ""),
  };
};

const checkoutHasPaymentInFlight = (session = {}) => {
  const attributes = session?.data?.attributes || session?.attributes || {};
  const statuses = [
    attributes.payment_intent?.attributes?.status || attributes.payment_intent?.status,
    ...(Array.isArray(attributes.payments)
      ? attributes.payments.map((payment) => payment?.attributes?.status || payment?.status)
      : []),
  ].map((status) => String(status || "").toLowerCase());
  return statuses.some((status) => ["pending", "processing"].includes(status));
};

const checkoutExpiryAt = (order = {}, session = order.paymongo?.raw) => {
  const storedExpiry = order.paymongo?.checkoutExpiresAt;
  if (storedExpiry && Number.isFinite(new Date(storedExpiry).getTime())) return new Date(storedExpiry);
  const providerCreatedAt = Number(session?.data?.attributes?.created_at ?? order.paymongo?.raw?.data?.attributes?.created_at);
  return Number.isFinite(providerCreatedAt) && providerCreatedAt > 0
    ? new Date(providerCreatedAt * 1000 + PAYMONGO_CHECKOUT_TIMEOUT_MS)
    : null;
};

const expireAbandonedCheckoutIfDue = async (order, now = new Date()) => {
  const status = String(order?.paymentStatus || "").toLowerCase();
  if (
    !order ||
    String(order.paymentProvider || "").toLowerCase() !== "paymongo" ||
    !["pending", "failed", "cancelled"].includes(status) ||
    String(order.workflowStatus || "").toLowerCase() !== "to_pay" ||
    order.paymongo?.retryInProgress ||
    !order.paymongo?.checkoutSessionId
  ) return order;

  const expiryAt = checkoutExpiryAt(order);
  if (!expiryAt || expiryAt > now) return order;

  const sessionId = String(order.paymongo.checkoutSessionId);
  const canCheckAgainAt = new Date(now.getTime() - PAYMONGO_EXPIRY_RECHECK_MS);
  const claimedOrder = await Order.findOneAndUpdate({
    _id: order._id,
    customer: order.customer,
    workflowStatus: "to_pay",
    paymentStatus: status,
    "paymongo.checkoutSessionId": sessionId,
    "paymongo.retryInProgress": { $ne: true },
    $and: [
      { $or: [{ "paymongo.lastExpirationCheckAt": null }, { "paymongo.lastExpirationCheckAt": { $lte: canCheckAgainAt } }] },
      { $or: [
        { "paymongo.checkoutExpiresAt": { $lte: now } },
        { "paymongo.checkoutExpiresAt": null, "paymongo.raw.data.attributes.created_at": { $lte: Math.floor((now.getTime() - PAYMONGO_CHECKOUT_TIMEOUT_MS) / 1000) } },
      ] },
    ],
  }, {
    $set: {
      "paymongo.checkoutExpiresAt": expiryAt,
      "paymongo.lastExpirationCheckAt": now,
    },
  }, { new: true });
  if (!claimedOrder) return order;

  try {
    let session = await getCheckoutSession(sessionId);
    if (checkoutSessionLooksPaid(session) || checkoutSessionLooksClosed(session)) {
      if (checkoutSessionLooksPaid(session)) assertPaymongoAmountMatchesOrder(claimedOrder, session);
      return applyPaymongoEventToOrder(claimedOrder, buildEventFromCheckoutSession(session), session);
    }
    if (checkoutHasPaymentInFlight(session)) return claimedOrder;

    try {
      session = await expireCheckoutSession(sessionId);
    } catch (expireError) {
      // A payment can enter processing between retrieval and expiry. Re-read
      // provider truth before deciding whether the order may be retried.
      session = await getCheckoutSession(sessionId);
      if (!checkoutSessionLooksPaid(session) && !checkoutSessionLooksClosed(session)) {
        console.warn("PayMongo checkout timeout could not expire the active session:", expireError.message);
        return claimedOrder;
      }
    }

    if (!checkoutSessionLooksPaid(session) && !checkoutSessionLooksClosed(session)) {
      session = await getCheckoutSession(sessionId);
    }
    if (checkoutSessionLooksPaid(session)) assertPaymongoAmountMatchesOrder(claimedOrder, session);
    if (checkoutSessionLooksPaid(session) || checkoutSessionLooksClosed(session)) {
      return applyPaymongoEventToOrder(claimedOrder, buildEventFromCheckoutSession(session), session);
    }
    return claimedOrder;
  } catch (error) {
    // Keep the order pending if PayMongo cannot confirm expiry; a replacement
    // checkout must never be created while the old session may still accept pay.
    console.warn("PayMongo checkout timeout check deferred:", error.message);
    return claimedOrder;
  }
};

const hydrateOrdersWithInventoryQrCodes = async (orders = [], options = {}) => {
  const includeTaskDetails = options.includeTaskDetails !== false;
  const orderList = Array.isArray(orders) ? orders : [orders];
  const responses = orderList.map(orderToResponse);
  const serialNumbers = Array.from(
    new Set(
      responses.flatMap((order) =>
        (order.items || []).flatMap((item) => collectItemSerialNumbers(item)),
      ),
    ),
  );
  const serialNumberSet = new Set(serialNumbers);
  const orderCodes = Array.from(
    new Set(
      responses
        .map((order) => String(order.orderCode || "").trim())
        .filter(Boolean),
    ),
  );
  const orderIds = Array.from(
    new Set(
      responses
        .map((order) => String(order.id || order._id || "").trim())
        .filter(Boolean),
    ),
  );

  const inventoryQueries = [];
  if (serialNumbers.length > 0) {
    inventoryQueries.push({
      "serialUnits.serialNumber": { $in: serialNumbers },
    });
  }
  if (orderCodes.length > 0) {
    inventoryQueries.push({
      "serialUnits.assignedOrderCode": { $in: orderCodes },
    });
  }
  if (orderIds.length > 0) {
    inventoryQueries.push({
      "serialUnits.assignedOrderId": { $in: orderIds },
    });
  }

  // Product serial arrays can grow large.  Return only the serial units that
  // belong to these orders rather than loading every unit stored on a product.
  const serialUnitMatches = [];
  if (serialNumbers.length > 0) {
    serialUnitMatches.push({ $in: ["$$unit.serialNumber", serialNumbers] });
  }
  if (orderCodes.length > 0) {
    serialUnitMatches.push({ $in: ["$$unit.assignedOrderCode", orderCodes] });
  }
  if (orderIds.length > 0) {
    serialUnitMatches.push({ $in: ["$$unit.assignedOrderId", orderIds] });
  }
  const productsRequest = inventoryQueries.length
    ? Product.aggregate([
      { $match: { $or: inventoryQueries } },
      {
        $project: {
          name: 1,
          sku: 1,
          serialUnits: {
            $filter: {
              input: "$serialUnits",
              as: "unit",
              cond: { $or: serialUnitMatches },
            },
          },
        },
      },
    ])
    : [];
  const customerIds = [...new Set(responses.map((order) => String(order.customer || "").trim())
    .filter((id) => mongoose.Types.ObjectId.isValid(id)))];
  // Inventory, task metadata and customer billing identities are independent.
  // Start the three reads together rather than adding a network round trip for
  // each stage of every Orders/receipt navigation.
  const [products, tasks, customers] = await Promise.all([
    productsRequest,
    includeTaskDetails && orderCodes.length
      ? Task.find({ "payload.orderCode": { $in: orderCodes } })
        .select("taskCode status assignedTechnicianName completedAt updatedAt proof payload")
        .sort({ updatedAt: -1 }).lean()
      : [],
    customerIds.length
      ? User.find({ _id: { $in: customerIds } }).select("name email phone mobileNumber billingAddress").lean()
      : [],
  ]);

  const inventoryUnitBySerial = new Map();
  const assignedInventoryUnits = new Map();
  const addAssignedInventoryUnit = (assignmentKey, unit) => {
    if (!assignmentKey) return;
    const existingUnits = assignedInventoryUnits.get(assignmentKey) || [];
    if (!existingUnits.some((existing) => existing.serialNumber === unit.serialNumber)) {
      existingUnits.push(unit);
    }
    assignedInventoryUnits.set(assignmentKey, existingUnits);
  };

  products.forEach((product) => {
    const productId = String(product._id || product.id || "");
    const productSku = String(product.sku || "").trim();
    const productName = String(product.name || "").trim();
    (product.serialUnits || []).forEach((unit) => {
      const serialNumber = String(unit.serialNumber || "").trim();
      if (!serialNumber) return;

      const inventoryUnit = {
        serialNumber,
        qrCode:
          String(unit.qrCode || "").trim() ||
          buildSerialQrCode(product, serialNumber),
        branch: String(unit.branch || "").trim(),
        status: String(unit.status || "").trim(),
        productId,
        productSku,
        productName,
      };

      if (serialNumberSet.has(serialNumber)) {
        inventoryUnitBySerial.set(serialNumber, inventoryUnit);
      }

      const assignedOrderCode = String(unit.assignedOrderCode || "").trim();
      const assignedOrderId = String(unit.assignedOrderId || "").trim();
      [assignedOrderCode, assignedOrderId].filter(Boolean).forEach((orderKey) => {
        [productId, productSku, productName.toLowerCase()]
          .filter(Boolean)
          .forEach((productKey) =>
            addAssignedInventoryUnit(`${orderKey}:${productKey}`, inventoryUnit),
          );
      });
    });
  });

  responses.forEach((order) => {
    order.items = (order.items || []).map((item) => {
      const existingUnits = Array.isArray(item.serialUnits)
        ? item.serialUnits
        : [];
      const existingUnitBySerial = new Map(
        existingUnits
          .map((unit) => [
            String(unit?.serialNumber || "").trim(),
            unit,
          ])
          .filter(([serialNumber]) => Boolean(serialNumber)),
      );
      let itemSerialNumbers = collectItemSerialNumbers(item);
      if (itemSerialNumbers.length === 0) {
        const itemProductKeys = [
          String(item.productId || "").trim(),
          String(item.sku || item.model || "").trim(),
          String(item.name || "").trim().toLowerCase(),
        ].filter(Boolean);
        const orderKeys = [
          String(order.orderCode || "").trim(),
          String(order.id || order._id || "").trim(),
        ].filter(Boolean);
        const assignedUnits = [];

        orderKeys.forEach((orderKey) => {
          itemProductKeys.forEach((productKey) => {
            (assignedInventoryUnits.get(`${orderKey}:${productKey}`) || [])
              .forEach((unit) => {
                if (
                  !assignedUnits.some(
                    (existing) => existing.serialNumber === unit.serialNumber,
                  )
                ) {
                  assignedUnits.push(unit);
                }
              });
          });
        });

        itemSerialNumbers = assignedUnits
          .slice(0, Number(item.quantity || assignedUnits.length) || assignedUnits.length)
          .map((unit) => unit.serialNumber);
        assignedUnits.forEach((unit) => {
          inventoryUnitBySerial.set(unit.serialNumber, unit);
        });
      }
      const hydratedUnits = itemSerialNumbers.map((serialNumber) => {
        const existingUnit = existingUnitBySerial.get(serialNumber) || {};
        const inventoryUnit = inventoryUnitBySerial.get(serialNumber) || {};

        return {
          serialNumber,
          qrCode:
            String(existingUnit.qrCode || "").trim() ||
            inventoryUnit.qrCode ||
            "",
          branch:
            inventoryUnit.branch ||
            String(existingUnit.branch || "").trim() ||
            String(item.sourceBranch || "").trim(),
          status:
            inventoryUnit.status ||
            String(existingUnit.status || "").trim(),
          productId:
            inventoryUnit.productId ||
            String(item.productId || "").trim(),
          productSku: inventoryUnit.productSku || "",
          productName:
            inventoryUnit.productName ||
            String(item.name || "").trim(),
        };
      });

      return {
        ...item,
        serialNumbers: itemSerialNumbers,
        serialUnits: hydratedUnits,
      };
    });
  });

  const taskByOrderCode = new Map();
  tasks.forEach((task) => {
    const orderCode = String(task?.payload?.orderCode || "").trim();
    if (orderCode && !taskByOrderCode.has(orderCode)) taskByOrderCode.set(orderCode, task);
  });

  const customerById = new Map(customers.map((customer) => [String(customer._id), customer]));

  responses.forEach((order) => {
    const task = taskByOrderCode.get(String(order.orderCode || "")) || null;
    const customer = customerById.get(String(order.customer || ""));
    const deliveryAddress = order.address || {};
    const addressText = [
      deliveryAddress.street,
      deliveryAddress.barangay,
      deliveryAddress.city,
      deliveryAddress.province,
      deliveryAddress.region,
      deliveryAddress.postalCode,
    ].filter(Boolean).join(", ");
    const billingAddress = customer?.billingAddress?.toObject?.() || customer?.billingAddress || {};
    const billingAddressText = [
      billingAddress.street,
      billingAddress.barangay,
      billingAddress.city,
      billingAddress.province,
      billingAddress.region,
      billingAddress.postalCode,
    ].filter(Boolean).join(", ");
    if (isCodOrder(order)) {
      order.paymentStatus = hasCodCollection(order) ? "paid" : "pending";
      order.receipt = { ...(order.receipt || {}), paymentStatus: order.paymentStatus, amountPaid: hasCodCollection(order) ? Number(order.codCollection.amount || 0) : 0 };
    }
    const paymentStatus = String(order.paymentStatus || order.receipt?.paymentStatus || "pending");
    const tracking = reconcileReopenedInstallationTracking(order, buildTrackingTimeline(order, task));
    order.tracking = {
      trackingNumber: String(order.trackingNumber || ""),
      estimatedDelivery: order.estimatedDelivery || "",
      estimatedArrival: order.estimatedArrival || "",
      currentStage: tracking.currentStage,
      currentLabel: tracking.currentLabel,
      timeline: tracking.timeline,
    };
    if (String(order.paymentMethod || "").toLowerCase() === "gcash") {
      order.paymentRetryCount = gcashPaymentAttemptCount(order);
      order.paymentRetriesRemaining = gcashPaymentAttemptsRemaining(order);
    }
    order.receiptAvailable = hasPrimaryReceipt(order);
    if (!order.receiptAvailable) {
      // Do not leak a historic placeholder receipt to the customer. Payment
      // metadata remains available for the payment/retry workflow, but no
      // invoice can be previewed or downloaded until it is official.
      order.receipt = {
        ...(order.receipt || {}),
        receiptNumber: "",
      };
      order.invoice = null;
      return;
    }
    const invoiceNumber = primaryReceiptNumber(order);
    order.invoice = {
      invoiceNumber,
      orderNumber: String(order.orderCode || order.id || ""),
      transactionDate: order.receipt?.issuedAt || order.createdAt || "",
      customer: {
        name: String(order.customerName || deliveryAddress.name || customer?.name || "Customer"),
        phone: String(deliveryAddress.phone || customer?.phone || customer?.mobileNumber || ""),
        email: String(customer?.email || ""),
      },
      billingAddress: billingAddressText
        ? { ...billingAddress, formatted: billingAddressText, sameAsDelivery: false }
        : { ...deliveryAddress, formatted: addressText, sameAsDelivery: true },
      deliveryAddress: { ...deliveryAddress, formatted: addressText },
      branch: String(order.stockSourceBranch || order.customerBranch || ""),
      payment: {
        method: String(order.paymentMethod || ""),
        status: paymentStatus,
        reference: String(order.receipt?.paymentReference || order.paymongo?.paymentId || order.paymongo?.checkoutSessionId || ""),
      },
      orderStatus: String(order.workflowLabel || workflowLabel(order.workflowStatus)),
      warranty: order.workflowStatus === "complete"
        ? "Warranty is active for installed units."
        : "Warranty activates after completed installation.",
      technician: task ? {
        name: String(task.assignedTechnicianName || order.assignedTechnician || ""),
        taskCode: String(task.taskCode || ""),
        status: String(task.status || ""),
        installedAt: task.completedAt || null,
      } : null,
    };
  });

  return responses;
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const createOrderNotification = async ({ customerId, title, message }) => {
  if (!customerId || !title || !message) return;
  try {
    const user = await User.findById(customerId).select("notifications");
    const notifications =
      user?.notifications?.toObject?.() || user?.notifications || {};
    if (
      notifications.inApp === false ||
      notifications.orderUpdates === false
    ) {
      return;
    }

    await createDedupedNotification({
      user: customerId,
      type: "order",
      title,
      message,
      targetType: "order",
      dedupeKey: `customer-order:${customerId}:${title}:${message}`,
    });
  } catch (error) {
    console.error("Failed to create order notification:", error);
  }
};

const createStaffOrderNotification = async ({ order, title, message }) => {
  if (!order || !title || !message) return;
  try {
    await notifyOperationalStaff({
      branch: String(order.stockSourceBranch || order.customerBranch || "").trim(),
      branches: [order.customerBranch, order.stockSourceBranch],
      title,
      message,
      type: "order",
      category: "order",
      targetId: String(order._id || order.id || ""),
      targetType: "order",
      route: "/admin/services/orders",
      dedupeKey: `staff-order:${order._id || order.orderCode}:${title}`,
      roles: ["admin", "superadmin", "manager", "owner"],
    });
  } catch (error) {
    console.warn("Failed to notify staff about order:", error);
  }
};

const canReceiveNotification = (user, type = "system") => {
  const notifications =
    user?.notifications?.toObject?.() || user?.notifications || {};
  if (notifications.inApp === false) return false;
  if (["order", "payment", "delivery"].includes(type) && notifications.orderUpdates === false) return false;
  if (["technician", "service", "warranty"].includes(type) && notifications.serviceUpdates === false) return false;
  if (["system", "inventory", "report"].includes(type) && notifications.systemAlerts === false) return false;
  if (["account", "security"].includes(type) && notifications.accountUpdates === false) return false;
  return true;
};

const notifyBranchAdminsForOrder = async (order) => {
  if (!order?.orderCode) return;
  try {
    await notifyOperationalStaff({
      branch: order.stockSourceBranch || order.customerBranch || "",
      branches: [order.customerBranch, order.stockSourceBranch],
      title: "New customer order",
      message: `Order ${order.orderCode} from ${order.customerName || "a customer"} is waiting in Admin Orders.`,
      type: "order",
      category: "order",
      targetId: String(order._id || order.id || ""),
      targetType: "order",
      route: "/admin/services/orders",
      dedupeKey: `new-order:${order._id || order.orderCode}`,
      roles: ["admin", "superadmin", "manager", "owner"],
    });
  } catch (error) {
    console.error("Failed to notify branch admins:", error);
  }
};

const notifyAssignedTechnician = async (technicianId, orderCode, task = {}) => {
  if (!technicianId) return;
  try {
    const technician = await User.findById(technicianId).select("notifications");
    if (!technician || !canReceiveNotification(technician, "technician")) return;
    const taskId = String(task?._id || task?.id || "").trim();
    const taskCode = String(task?.taskCode || "").trim();
    await createDedupedNotification({
      user: technician._id,
      type: "technician",
      category: "task_assignment",
      title: "Work order assigned to you",
      message: `Order ${orderCode} is assigned to you${taskCode ? ` (${taskCode})` : ""}. Open My Work to review it.`,
      targetId: taskId || taskCode || orderCode,
      targetType: "task",
      route: taskId
        ? `/technician/task/${encodeURIComponent(taskId)}/information`
        : "/technician/tasks?status=pending&schedule=all",
      dedupeKey: `task-assignment:${taskCode || orderCode}:${technician._id}`,
    }, { dedupeMinutes: 0 });
  } catch (error) {
    console.error("Failed to notify assigned technician:", error);
  }
};

const getUserDisplayName = (user = {}) =>
  user.name ||
  `${user.name_first || ""} ${user.name_last || ""}`.trim() ||
  user.email ||
  "";

const resolveTechnicianAssignment = async (options = {}) => {
  const technicianId = String(options.assignedTechnicianId || "").trim();
  const technicianName = String(options.assignedTechnicianName || options.assignedTechnician || "").trim();
  if (!technicianId) {
    return { assignedTechnicianId: "", assignedTechnicianName: technicianName };
  }
  if (!mongoose.Types.ObjectId.isValid(technicianId)) throw new HttpError(400, "Choose a valid technician account.");

  const technician = await User.findOne({
    _id: technicianId,
    role: "technician",
    isDeleted: { $ne: true },
    accountStatus: { $nin: ["deleted", "disabled"] },
  }).select("name name_first name_last email activeBranch assignedBranch");

  if (!technician) {
    throw new HttpError(404, "Selected technician was not found.");
  }
  if (options.branch && (technician.activeBranch || technician.assignedBranch) !== options.branch) throw new HttpError(409, "Choose a technician from the order's fulfillment branch.");

  return {
    assignedTechnicianId: String(technician._id || ""),
    assignedTechnicianName: getUserDisplayName(technician) || technicianName || "Technician",
  };
};

const buildOrderTaskItems = (order = {}) =>
  (order.items || []).map((item) => {
    const serialUnits = Array.isArray(item.serialUnits)
      ? item.serialUnits.map((unit) => ({
          serialNumber: String(unit?.serialNumber || "").trim(),
          qrCode: String(unit?.qrCode || "").trim(),
        }))
      : [];
    const serialNumbers = Array.from(
      new Set(
        [
          ...(Array.isArray(item.serialNumbers) ? item.serialNumbers : []),
          ...serialUnits.map((unit) => unit.serialNumber),
        ]
          .map((serial) => String(serial || "").trim())
          .filter(Boolean),
      ),
    );

    return {
      productId: String(item.productId || "").trim(),
      name: String(item.name || "AC Unit").trim(),
      price: Number(item.price || 0),
      quantity: Number(item.quantity || 1),
      specs: String(item.specs || "").trim(),
      sourceBranch: String(item.sourceBranch || order.stockSourceBranch || "").trim(),
      serialNumbers,
      serialUnits,
    };
  });

const buildOrderTaskAddress = (order = {}) =>
  [
    order.address?.street,
    order.address?.barangay,
    order.address?.city,
    order.address?.province,
    order.address?.postalCode,
  ]
    .map((part) => String(part || "").trim())
    .filter(Boolean)
    .join(", ");

const createTaskForOrder = async (order, options = {}) => {
  if (!order) return null;
  // Assignment and recovery must not leave a dispatched order with a pending task.
  const activateTask = shouldActivateOrderTask(order, options.activate);
  const existingTask = await findLinkedTaskForOrder(order);
  if (existingTask?.payload?.visitAttempt?.awaitingAdmin) throw new HttpError(409, 'Use Visit follow-up to confirm the next visit before changing this work order.');
  if (activateTask && existingTask && !["pending", "accepted", "on-the-way", "arrived", "installing", "rescheduled", "in-progress"].includes(String(existingTask.status || "").toLowerCase())) {
    throw new HttpError(409, `This ${existingTask.status} technician work order cannot be activated by assignment recovery.`);
  }
  const assignment = await resolveTechnicianAssignment({ ...options, branch: order.stockSourceBranch || order.customerBranch || "" });
  if (!assignment.assignedTechnicianId && !String(existingTask?.assignedTechnicianId || "").trim()) {
    throw new HttpError(400, "Select one technician before creating this work order.");
  }
  const changingTechnician = Boolean(existingTask?.assignedTechnicianId && assignment.assignedTechnicianId &&
    String(existingTask.assignedTechnicianId) !== String(assignment.assignedTechnicianId));
  if (changingTechnician && (existingTask.payload?.checkIn?.checkedInAt || String(existingTask.status || "").toLowerCase() === "installing")) {
    throw new HttpError(409, "This technician has already started the visit. Do not reassign it through order recovery; use the visit follow-up workflow.");
  }
  const taskItems = buildOrderTaskItems(order);
  const taskSerialNumbers = Array.from(
    new Set(
      taskItems
        .flatMap((item) => item.serialNumbers)
        .map((serial) => String(serial || "").trim())
        .filter(Boolean),
    ),
  );
  const taskQrCodes = Array.from(
    new Set(
      taskItems
        .flatMap((item) => item.serialUnits || [])
        .map((unit) => String(unit.qrCode || "").trim())
        .filter(Boolean),
    ),
  );
  if (existingTask) {
    let changed = false;
    if (activateTask && ["pending", "accepted", "on-the-way", "arrived", "rescheduled"].includes(String(existingTask.status || "").toLowerCase())) {
      existingTask.status = "in-progress";
      changed = true;
    }
    if (assignment.assignedTechnicianId || assignment.assignedTechnicianName) {
      if (assignment.assignedTechnicianId && existingTask.assignedTechnicianId && String(assignment.assignedTechnicianId) !== String(existingTask.assignedTechnicianId)) {
        existingTask.payload = { ...(existingTask.payload || {}), checkIn: null };
        existingTask.proof = {};
      }
      existingTask.assignedTechnicianId =
        assignment.assignedTechnicianId || existingTask.assignedTechnicianId;
      existingTask.assignedTechnicianName =
        assignment.assignedTechnicianName || existingTask.assignedTechnicianName;
      changed = true;
    }
    if (options.installationDate || options.estimatedArrival) {
      existingTask.scheduledDate = String(
        options.installationDate ||
          options.estimatedArrival ||
          existingTask.scheduledDate ||
          "",
      );
      changed = true;
    }
    if (options.timeSlot || order.installationTimeSlot) {
      existingTask.timeSlot = String(options.timeSlot || order.installationTimeSlot);
      changed = true;
    }
    if (options.forceRefreshTask) changed = true;
    if (changed) {
      existingTask.payload = {
        ...(existingTask.payload || {}),
        orderId: order.id,
        orderCode: order.orderCode,
        items: taskItems,
        serialNumbers: taskSerialNumbers,
        qrCodes: taskQrCodes,
        customerAddress: order.address,
        customerName: order.customerName,
        customerPhone: String(order.address.phone || ""),
        assignedTechnicianId: existingTask.assignedTechnicianId,
        assignedTechnicianName: existingTask.assignedTechnicianName,
        scheduledDate: existingTask.scheduledDate,
        timeSlot: existingTask.timeSlot,
        status: existingTask.status,
        activatedAt: activateTask ? new Date().toISOString() : existingTask.payload?.activatedAt || null,
        orderWorkflowStatus: order.workflowStatus,
        deliveryStatus: order.deliveryStatus || "",
        dispatchedAt: order.dispatchedAt || null,
        updatedAt: new Date().toISOString(),
      };
      await assertNoTaskScheduleConflict({
        scheduledDate: existingTask.scheduledDate,
        timeSlot: existingTask.timeSlot,
        participantIds: [existingTask.assignedTechnicianId],
        excludeTaskId: existingTask._id,
      });
      await existingTask.save();
      if (assignment.assignedTechnicianId) {
        await notifyAssignedTechnician(
          assignment.assignedTechnicianId,
          order.orderCode,
          existingTask,
        );
      }
    }
    return existingTask;
  }

  const branch = order.stockSourceBranch || "";
  const addressText = buildOrderTaskAddress(order);
  const itemNames = taskItems.map((item) => item.name).filter(Boolean).join(", ");

  const task = new Task({
    taskCode: `TSK-${Date.now()}`,
    title: `Fulfill ${order.orderCode}`,
    customer: order.customerName,
    address: addressText || order.address.name || "Customer address",
    customerId: String(order.customer || ""),
    customerEmail: "",
    customerPhone: String(order.address.phone || ""),
    unitId: "",
    unitName: itemNames || `Order ${order.orderCode}`,
    unitType: "order",
    issueType: "Order Fulfillment",
    description: `Deliver and install items for order ${order.orderCode}.`,
    assignedTechnicianId: assignment.assignedTechnicianId,
    assignedTechnicianName: assignment.assignedTechnicianName,
    status: activateTask ? "in-progress" : "pending",
    priority: "medium",
    scheduledDate:
      options.installationDate ||
      order.installationDate ||
      order.estimatedDelivery ||
      new Date().toISOString().split("T")[0],
    timeSlot: String(options.timeSlot || order.installationTimeSlot || "TBD"),
    assignedRole: "technician",
    branch,
    payload: {
      orderId: order.id,
      orderCode: order.orderCode,
      items: taskItems,
      serialNumbers: taskSerialNumbers,
      qrCodes: taskQrCodes,
      customerAddress: order.address,
      customerName: order.customerName,
      customerPhone: String(order.address.phone || ""),
      assignedTechnicianId: assignment.assignedTechnicianId,
      assignedTechnicianName: assignment.assignedTechnicianName,
      orderWorkflowStatus: order.workflowStatus,
      deliveryStatus: order.deliveryStatus || "",
      dispatchedAt: order.dispatchedAt || null,
      scheduledDate:
        options.installationDate ||
        order.installationDate ||
        order.estimatedDelivery ||
        "",
      timeSlot: String(options.timeSlot || order.installationTimeSlot || "TBD"),
      status: activateTask ? "in-progress" : "pending",
      activatedAt: activateTask ? new Date().toISOString() : null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
  });

  await assertNoTaskScheduleConflict({
    scheduledDate: task.scheduledDate,
    timeSlot: task.timeSlot,
    participantIds: [task.assignedTechnicianId],
  });
  await task.save();

  if (assignment.assignedTechnicianId) {
    await notifyAssignedTechnician(assignment.assignedTechnicianId, order.orderCode, task);
  }
  return task;
};

const findLinkedTaskForOrder = (order) =>
  Task.findOne({
    $or: [
      { "payload.orderId": String(order._id || order.id || "") },
      { "payload.orderCode": order.orderCode },
    ],
  });

const parseCapacityHp = (value = "") => {
  const match = String(value || "").match(/(\d+(?:\.\d+)?)/);
  return match ? Number(match[1]) : 0;
};

const findProductSerialUnit = async (serialNumber) => {
  const escapedSerial = String(serialNumber || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const product = await Product.findOne({
    "serialUnits.serialNumber": new RegExp(`^${escapedSerial}$`, "i"),
  }).select("-imageData");

  if (!product) return { product: null, serialUnit: null };
  const serialUnit = (product.serialUnits || []).find(
    (unit) =>
      String(unit.serialNumber || "").toLowerCase() ===
      String(serialNumber || "").toLowerCase(),
  );
  return { product, serialUnit };
};

const getTaskSerialNumbers = (task) => {
  const payload = task?.payload || {};
  const items = Array.isArray(payload.items) ? payload.items : [];
  const directSerials = Array.isArray(payload.serialNumbers) ? payload.serialNumbers : [];
  return Array.from(
    new Set(
      [...directSerials, ...items
        .flatMap((item) => [
          ...(Array.isArray(item.serialNumbers) ? item.serialNumbers : []),
          ...(Array.isArray(item.serialUnits)
            ? item.serialUnits.map((unit) => unit?.serialNumber)
            : []),
        ])]
        .map((serial) => String(serial || "").trim())
        .filter(Boolean),
    ),
  );
};

const getAmpRegistrations = (task) => {
  const registrations = task?.payload?.ampRegistrations;
  return registrations && typeof registrations === "object" && !Array.isArray(registrations)
    ? registrations
    : {};
};

const getTaskCompletionBlocker = (order, linkedTask) => {
  if (!linkedTask) {
    return `Order ${order.orderCode} has no linked technician task yet. Use Repair Task, then complete the technician workflow.`;
  }

  const registrations = getAmpRegistrations(linkedTask);
  const requiredSerials = getTaskSerialNumbers(linkedTask);
  const pendingSerials = requiredSerials.filter(
    (serial) => registrations[serial]?.status !== "registered",
  );
  if (pendingSerials.length > 0) {
    return `Order ${order.orderCode} still needs AMP QR registration for ${pendingSerials.join(", ")}.`;
  }

  if (String(linkedTask.status || "").toLowerCase() !== "completed") {
    return `Order ${order.orderCode} is waiting for technician task ${linkedTask.taskCode || linkedTask.id} to be completed.`;
  }

  const proof = linkedTask.proof || linkedTask.payload?.proof || {};
  const hasInstallationPhoto = (proof?.afterPhotos || []).some((photo) =>
    Boolean(String(photo?.uri || "").trim()),
  );
  if (!hasInstallationPhoto) {
    return `Order ${order.orderCode} needs an installed-unit photo from the technician before it can be closed.`;
  }

  return "";
};

const syncInstalledUnitsFromTask = async (task) => {
  return require("./taskController").ensureInstalledCustomerUnitsForTask(task);
};

const createOrder = async (req, res) => {
  const user = req.authUser;
  res.set("X-AeroPulse-Order-Controller", "mobile-order-bridge-2026-05-25");
  const {
    items = [],
    address = {},
    addressId = "",
    paymentMethod = "cod",
    total = 0,
    subtotal = 0,
    subtotalAmount = 0,
    vatAmount = 0,
    taxAmount = 0,
    shippingFee = 0,
    deliveryFee = 0,
    discountAmount = 0,
    paymentReturnTarget = "",
    returnTarget = "",
    clientType = "",
    platform = "",
    idempotencyKey: bodyIdempotencyKey = "",
  } = req.body;
  const idempotencyKey = String(
    req.get("Idempotency-Key") || bodyIdempotencyKey || "",
  ).trim().slice(0, 160);

  if (idempotencyKey) {
    const existingOrder = await Order.findOne({
      customer: user._id,
      idempotencyKey,
    });
    if (existingOrder) {
      if (isOnlinePaymentMethod(existingOrder.paymentMethod)) {
        const existingProvider = String(existingOrder.paymentProvider || "paymongo").toLowerCase();
        const existingPayment = existingProvider === "xendit" ? existingOrder.xendit : existingOrder.paymongo;
        const existingCheckoutUrl = String(existingPayment?.checkoutUrl || "").trim();
        const existingCheckoutId = String(existingPayment?.checkoutSessionId || existingPayment?.paymentSessionId || "").trim();
        if (!existingCheckoutUrl && !existingCheckoutId && ["pending", "failed"].includes(existingOrder.paymentStatus)) {
          const failedCheckout = existingOrder.workflowStatus === "cancelled" && existingOrder.paymentStatus === "failed";
          return res.status(409).json({
            message: failedCheckout
              ? "The previous payment checkout could not be started. You can submit the order again."
              : "This order is still being prepared. Check My Orders or try again shortly.",
            code: failedCheckout ? "ORDER_CHECKOUT_FAILED" : "ORDER_CHECKOUT_IN_PROGRESS",
          });
        }
        return res.status(409).json({
          message: "This order already exists. Review its payment status before paying again.",
          code: "ORDER_PAYMENT_RETRY_REQUIRED",
          orderId: String(existingOrder._id),
        });
      }
      const [hydratedOrder] = await hydrateOrdersWithInventoryQrCodes([existingOrder]);
      return res.status(200).json({
        order: {
          ...hydratedOrder,
          paymentUrl: checkoutUrlForOrder(hydratedOrder),
        },
        payment: checkoutUrlForOrder(hydratedOrder)
          ? {
              provider: hydratedOrder.paymentProvider || "paymongo",
              checkoutSessionId: checkoutSessionIdForOrder(hydratedOrder),
              checkoutUrl: checkoutUrlForOrder(hydratedOrder),
              status: hydratedOrder.xendit?.status || hydratedOrder.paymongo?.status || "active",
            }
          : null,
        idempotentReplay: true,
      });
    }
  }
  if (String(paymentMethod).toLowerCase() !== "cod" && !isOnlinePaymentMethod(paymentMethod)) {
    return res.status(400).json({ message: "Choose a supported cash-on-delivery or online payment method. Payment upon installation is no longer available for new orders." });
  }
  const usesOnlinePayment = isOnlinePaymentMethod(paymentMethod);
  let paymentProvider = "";
  if (usesOnlinePayment) {
    try {
      paymentProvider = configuredPaymentProvider();
    } catch (error) {
      return res.status(error.status || 500).json({ message: error.message });
    }
  }
  const isCodCheckout = String(paymentMethod || "").toLowerCase() === "cod";
  const checkoutReturnTarget = normalizePaymentReturnTarget(
    paymentReturnTarget || returnTarget || clientType || platform,
  );
  const savedAddresses = Array.isArray(user.addresses)
    ? user.addresses.map((item) => normalizeAddress(item, user.phone))
    : [];
  const userProfileAddress = user.billingAddress?.toObject?.() || user.billingAddress || {};
  const userLocationAddress =
    user.location?.address?.toObject?.() || user.location?.address || {};
  const fallbackLegacyAddress = normalizeAddress({
    name:
      user.name || `${user.name_first || ""} ${user.name_last || ""}`.trim(),
    phone: user.phone || "",
    street: userProfileAddress.street || userLocationAddress.street || user.address || "",
    barangay: userProfileAddress.barangay || userLocationAddress.barangay || "",
    city: userProfileAddress.city || userLocationAddress.city || "",
    province: userProfileAddress.province || userLocationAddress.province || "",
    region: userProfileAddress.region || userLocationAddress.region || "",
    postalCode: userLocationAddress.postalCode || "",
  });
  const payloadAddress = mergeAddress(normalizeAddress(address), {
    name:
      user.name || `${user.name_first || ""} ${user.name_last || ""}`.trim(),
    phone: user.phone || "",
  });

  const requestedId = String(addressId || address.id || address._id || "").trim();
  const selectedSavedAddress = requestedId ? savedAddresses.find((item) => item._id === requestedId) : null;
  if (requestedId && !selectedSavedAddress) {
    return res.status(400).json({
      message: "That saved address is no longer available. Select another delivery address for this order.",
      code: "DELIVERY_ADDRESS_REQUIRED",
    });
  }
  const normalizedAddress = selectedSavedAddress || ensureOrderAddress((() => {
    if (isValidAddress(payloadAddress)) return payloadAddress;

    if (savedAddresses.length > 0) {
      const matchedByFields = savedAddresses.find(
        (item) =>
          item.street === payloadAddress.street &&
          item.city === payloadAddress.city &&
          item.phone === payloadAddress.phone &&
          item.name === payloadAddress.name,
      );
      if (matchedByFields) {
        const mergedByFields = mergeAddress(matchedByFields, payloadAddress);
        if (isValidAddress(mergedByFields)) return mergedByFields;
      }
      const defaultAddress = savedAddresses.find((item) => item.isDefault);
      const mergedDefault = mergeAddress(defaultAddress || savedAddresses[0], payloadAddress);
      if (isValidAddress(mergedDefault)) return mergedDefault;
    }

    return fallbackLegacyAddress;
  })(), user);

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ message: "Order items are required." });
  }
  if (!isValidAddress(normalizedAddress)) {
    return res.status(400).json({
      message: `Please add or select a complete delivery address before checkout: ${getAddressValidationMessage(normalizedAddress)}.`,
      code: "DELIVERY_ADDRESS_REQUIRED",
    });
  }

  // A timestamp alone can collide when two customers submit at the same
  // millisecond. The suffix keeps every transaction and serial reservation
  // independently traceable.
  const orderCode = `ORD-${Date.now()}-${randomSerialToken()}`;
  // Cash-on-delivery has one primary order receipt immediately. Online
  // payments receive this deterministic number only after PayMongo confirms
  // payment, so retries and failures cannot create invoice tickets.
  const receiptNumber = usesOnlinePayment ? "" : `RCP-${orderCode}`;
  const trackingNumber = `TRK-${Math.floor(Math.random() * 1000000000)}`;
  const eta = new Date();
  eta.setDate(eta.getDate() + 7);
  const installDate = new Date(eta);
  installDate.setDate(installDate.getDate() + 1);

  const preferredBranch = await resolvePreferredBranch(normalizedAddress);
  if (!preferredBranch) {
    throw new HttpError(
      422,
      "This delivery address is outside the configured service areas. Please select a covered address.",
    );
  }
  try {
    await ensureSampleInventory();
  } catch (error) {
    console.error("Failed to prepare product inventory for order:", error);
  }
  const assignedTechnician = preferredBranch
    ? `${preferredBranch} Technician Team`
    : "";

  const createOrderDocument = async (session = null) => {
    const resolvedItems = [];
    const completedReservations = [];
    const releaseCompletedReservations = async () => {
      await Promise.allSettled(
        completedReservations.reverse().map(async (reservation) => {
          await restoreReservedProductStock(
            reservation.productId,
            reservation.branch,
            reservation.quantity,
            reservation.hasBranchSnapshot,
          );
          await releaseReservedSerialUnits(
            reservation.productId,
            reservation.serialNumbers,
          );
        }),
      );
    };
    let lastSourceBranch = null;
    try {
      for (const item of items) {
        const quantityNeeded = parsePositiveWholeQuantity(item?.quantity);
        if (quantityNeeded === null) {
          throw new HttpError(400, "Each cart quantity must be a positive whole number.");
        }

        const product = await resolveProductForOrderItem(item, session);
        if (!product) {
          throw new HttpError(
            404,
            `Product not found: ${item.name || item.productId || item.id || item.model || item.sku}`,
          );
        }
        if (product.isActive === false) throw new HttpError(409, `${product.name} is archived and cannot be purchased.`);

        // The delivery branch is part of the customer's order. Never fulfil
        // it from a nearby branch merely because that branch has stock: doing
        // so made a branch-specific zero quantity appear available.
        const hasAssignedBranchInventory = Boolean(product.branchStock?.has?.(preferredBranch));
        const assignedBranchStock = Number(product.branchStock?.get?.(preferredBranch) || 0);
        if (!hasAssignedBranchInventory || assignedBranchStock <= 0) {
          throw new HttpError(409, "This branch currently has no stock of this item");
        }
        if (assignedBranchStock < quantityNeeded) {
          throw new HttpError(409, `This branch does not have enough stock of ${product.name}.`);
        }
        const finalBranch = preferredBranch;
        const hasBranchSnapshot = true;

        lastSourceBranch = finalBranch;
        let serialUnits = [];
        let serialNumbers = [];
        serialUnits = await reserveSerialUnitsForOrder(
          product,
          finalBranch,
          quantityNeeded,
          orderCode,
          session,
        );
        serialNumbers = serialUnits.map((unit) => unit.serialNumber);
        try {
          await decrementProductStockForOrder(
            product,
            finalBranch,
            quantityNeeded,
            hasBranchSnapshot,
            session,
          );
        } catch (error) {
          await releaseReservedSerialUnits(product._id, serialNumbers, session);
          throw error;
        }

        completedReservations.push({
          productId: product._id,
          branch: finalBranch,
          quantity: quantityNeeded,
          hasBranchSnapshot,
          serialNumbers,
        });
        resolvedItems.push({
          productId: String(product.id || ""),
          sku: String(product.sku || "").trim(),
          name: product.name,
          model: String(product.sku || "").trim(),
          price: Number(product.price || 0),
          quantity: quantityNeeded,
          specs: product.specs || "",
          horsepower: parseCapacityHp(product.specs),
          serialNumbers,
          serialUnits,
          sourceBranch: finalBranch,
        });
      }
    } catch (error) {
      // Atlas transactions roll back automatically. A development or legacy
      // Mongo deployment may not support transactions, so compensate every
      // earlier reservation before reporting a failed order.
      if (!session) {
        await releaseCompletedReservations();
      }
      throw error;
    }

    const itemsSummary = resolvedItems
      .map((item) => `${item.name}${item.horsepower ? ` (${item.horsepower} HP)` : ""} x${item.quantity}`)
      .join(", ");
    const stockSourceBranch = lastSourceBranch || preferredBranch;
    const serverTotals = calculateOrderTotals(resolvedItems, stockSourceBranch);
    const normalizedSubtotal = serverTotals.subtotal;
    const normalizedVat = serverTotals.vatAmount;
    const normalizedShipping = serverTotals.shippingFee;
    const normalizedDiscount = serverTotals.discountAmount;
    const normalizedTotal = serverTotals.total;
    const orderPayload = {
      orderCode,
      // The compound unique index includes every customer even when a request
      // omits its key. Give keyless purchases distinct identities instead of
      // colliding on null; client-supplied retry keys still replay above.
      idempotencyKey: idempotencyKey || `server:${crypto.randomUUID()}`,
      customer: user._id,
      customerName: user.name || `${user.name_first} ${user.name_last}`.trim(),
      items: resolvedItems,
      address: normalizedAddress,
      paymentMethod,
      paymentProvider,
      paymentStatus: "pending",
      trackingNumber,
      estimatedDelivery: eta.toISOString().split("T")[0],
      estimatedArrival: eta.toISOString(),
      installationDate: installDate.toISOString(),
      assignedTechnician,
      customerBranch: preferredBranch,
      stockSourceBranch,
      receipt: {
        receiptNumber,
        issuedAt: new Date().toISOString(),
        paymentMethod,
        paymentProvider: usesOnlinePayment ? paymentProvider : "",
        paymentReference: "",
        paymentStatus: "pending",
        // Online orders are only paid after provider verification/webhook.
        // Storing the total here made pending card/GCash orders look paid in
        // receipts even though no money had been confirmed.
        amountPaid: 0,
        subtotalAmount: normalizedSubtotal,
        vatAmount: normalizedVat,
        shippingFee: normalizedShipping,
        discountAmount: normalizedDiscount,
        itemsSummary,
      },
      subtotalAmount: normalizedSubtotal,
      vatAmount: normalizedVat,
      shippingFee: normalizedShipping,
      discountAmount: normalizedDiscount,
      totalAmount: normalizedTotal,
      workflowStatus: isCodCheckout ? "to_deliver" : "to_pay",
      status: "pending",
      stockReservationStatus: "reserved",
      fulfillmentTimeline: [
        {
          stage: "placed",
          label: fulfillmentStages.placed,
          detail: "Order submitted",
          timestamp: new Date(),
        },
      ],
    };

    if (!session) {
      try {
        return await Order.create(orderPayload);
      } catch (error) {
        await releaseCompletedReservations();
        throw error;
      }
    }
    const created = await Order.create([orderPayload], { session });
    return Array.isArray(created) ? created[0] : created;
  };

  const isTransactionUnsupportedError = (error) => {
    const message = String(error?.message || "");
    return (
      message.includes("Transaction numbers are only allowed") ||
      message.includes("replica set member or mongos") ||
      message.includes("Cannot use a session that has ended") ||
      message.includes("This MongoDB deployment does not support retryable writes")
    );
  };

  const attemptCreateOrder = async () => {
    const session = await mongoose.startSession();
    try {
      let createdOrder = null;
      await session.withTransaction(async () => {
        createdOrder = await createOrderDocument(session);
      });
      return createdOrder;
    } catch (error) {
      if (!isTransactionUnsupportedError(error)) throw error;
      console.warn("Mongo transactions unavailable; creating order without transaction.");
      return createOrderDocument(null);
    } finally {
      await session.endSession();
    }
  };

  const isRetryableTransactionError = (error) => {
    const message = String(error?.message || "");
    return (
      message.includes("WriteConflict") ||
      message.includes("TransientTransactionError")
    );
  };

  try {
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      let order = null;
      let checkout = null;
      try {
        order = await attemptCreateOrder();
        if (usesOnlinePayment) {
          checkout = paymentProvider === "xendit"
            ? await attachXenditCheckout(order, { req, returnTarget: checkoutReturnTarget })
            : await attachPaymongoCheckout(order, { req, returnTarget: checkoutReturnTarget });
        }
        // Starting an external checkout is not a completed payment action.
        // Online-order customer and staff notifications are created only by
        // applyPaymongoEventToOrder after PayMongo has verified payment. COD
        // submission is already a completed action, so it can notify here.
        if (!usesOnlinePayment) {
          await createOrderNotification({
            customerId: user._id,
            title: "Order received",
            message: `Your order ${order.orderCode} has been received and is awaiting dispatch. Payment will be collected on delivery. You can track its status in My Orders.`,
          });
          await notifyBranchAdminsForOrder(order);
        }

        // Online confirmation is sent only after a verified PayMongo success.
        // COD keeps its existing order-received email at order creation.
        if (!usesOnlinePayment && canSendEmail()) {
          try {
            const content = orderEmail({ order, title: "Order received", introduction: "Thank you for your order. Your branch will review it and arrange delivery.", paymentLine: "Cash on delivery · To be paid when your order arrives." });
            await sendEmail({
              to: user.email,
              subject: `Order Confirmation - ${order.orderCode}`,
              ...content,
            });
          } catch (emailErr) {
            console.error("Failed to send order email:", emailErr);
          }
        }

        const [hydratedOrder] = await hydrateOrdersWithInventoryQrCodes([order]);
        return res.status(201).json({
          order: {
            ...hydratedOrder,
            paymentUrl: checkout?.checkoutUrl || checkoutUrlForOrder(hydratedOrder),
          },
          payment: checkout
            ? {
                provider: order.paymentProvider,
                checkoutSessionId: checkout.id,
                checkoutUrl: checkout.checkoutUrl,
                status: checkout.status,
              }
            : null,
        });
      } catch (error) {
        // An online order reserves stock before the payment provider creates
        // its checkout session. Restore that reservation whenever the provider
        // cannot start, so the customer can retry without a silent, blocked
        // cart or an orphaned unpaid order.
        if (order && usesOnlinePayment && !checkout) {
          await rollbackUnpaidOnlineOrder(order);
        }
        if (error instanceof HttpError) {
          return res.status(error.status).json({
            message: error.message,
            ...(order && usesOnlinePayment && !checkout ? { code: "ORDER_CHECKOUT_FAILED" } : {}),
          });
        }
        if (error instanceof PaymongoError) {
          return res.status(error.status || 502).json({
            message: `Unable to start PayMongo checkout: ${error.message}`,
            ...(order && !checkout ? { code: "ORDER_CHECKOUT_FAILED" } : {}),
          });
        }
        if (error instanceof XenditError) {
          return res.status(error.status || 502).json({
            message: `Unable to start Xendit checkout: ${error.message}`,
            ...(order && !checkout ? { code: "ORDER_CHECKOUT_FAILED" } : {}),
          });
        }
        lastError = error;
        if (!isRetryableTransactionError(error)) break;
      }
    }
    console.error("Failed to create order:", lastError);
    if (lastError?.code === 11000 && idempotencyKey) {
      return res.status(409).json({ message: "This order is already being processed. Check My Orders or try again shortly.", code: "ORDER_CHECKOUT_IN_PROGRESS" });
    }
    return res
      .status(500)
      .json({
        message:
          process.env.NODE_ENV === "production" || !lastError?.message
            ? "Unable to create order right now."
            : `Unable to create order right now: ${lastError.message}`,
      });
  } catch (error) {
    console.error("Failed to create order:", error);
    return res
      .status(500)
      .json({
        message:
          process.env.NODE_ENV === "production" || !error?.message
            ? "Unable to create order right now."
            : `Unable to create order right now: ${error.message}`,
      });
  }
};

const getOrderForAdminAction = async (req, orderId) => {
  const conditions = [{ orderCode: orderId }];
  if (mongoose.Types.ObjectId.isValid(orderId)) conditions.unshift({ _id: orderId });
  const baseQuery = { $or: conditions };
  const query = { ...baseQuery };
  if (req.authUser.role !== "superadmin" && req.activeBranch) {
    query.$and = [
      baseQuery,
      {
        $or: [
          { customerBranch: req.activeBranch },
          { stockSourceBranch: req.activeBranch },
        ],
      },
    ];
    delete query.$or;
  }
  return Order.findOne(query);
};

const applyOrderLifecycleAction = async (order, action, options = {}) => {
  const config = lifecycleActions[action];
  if (!config) {
    throw new HttpError(400, "Invalid action.");
  }
  if (["complete", "cancelled"].includes(order.workflowStatus)) {
    throw new HttpError(
      409,
      `Order ${order.orderCode} is already ${workflowLabel(order.workflowStatus)} and cannot be changed.`,
    );
  }
  const isCod = isCodOrder(order);
  if (isCod && action === "approve") throw new HttpError(409, "COD orders do not require payment approval. Use Mark Dispatched; the technician confirms cash collection after GPS check-in.");
  if (!config.from.includes(order.workflowStatus) && !(isCod && action === "dispatch" && order.workflowStatus === "to_pay")) {
    throw new HttpError(
      409,
      `Cannot ${action} order ${order.orderCode} while it is ${workflowLabel(order.workflowStatus)}.`,
    );
  }
  if (
    action === "approve" &&
    ["paymongo", "xendit"].includes(String(order.paymentProvider || "").toLowerCase()) &&
    String(order.paymentStatus || "").toLowerCase() !== "paid"
  ) {
    throw new HttpError(
      409,
      `Order ${order.orderCode} is waiting for online payment confirmation.`,
    );
  }
  if (action === "complete") {
    if (isCod && !hasCodCollection(order)) throw new HttpError(409, "The assigned technician must confirm cash collection before completing this COD order.");
    const linkedTask = await findLinkedTaskForOrder(order);
    const proof = linkedTask?.proof || linkedTask?.payload?.proof || {};
    const hasInstallationPhoto = (proof?.afterPhotos || []).some((photo) =>
      Boolean(String(photo?.uri || "").trim()),
    );
    if (!linkedTask || linkedTask.status !== "completed" || !hasInstallationPhoto) {
      throw new HttpError(
        409,
        getTaskCompletionBlocker(order, linkedTask) ||
          `Order ${order.orderCode} cannot be completed until the technician task is completed with proof.`,
      );
    }
  }

  const linkedTaskBeforeAction = action === "dispatch" ? await findLinkedTaskForOrder(order) : null;
  const assignmentOptions = action === "approve" || action === "dispatch" || options.assignedTechnicianId || options.assignedTechnicianName
    ? {
        ...options,
        assignedTechnicianId: options.assignedTechnicianId || order.assignedTechnicianId || linkedTaskBeforeAction?.assignedTechnicianId || "",
        assignedTechnicianName: options.assignedTechnicianName || order.assignedTechnician || linkedTaskBeforeAction?.assignedTechnicianName || "",
      }
    : options;
  const assignment = await resolveTechnicianAssignment({ ...assignmentOptions, branch: order.stockSourceBranch || order.customerBranch || "" });
  if (action === "dispatch" && !assignment.assignedTechnicianId) {
    throw new HttpError(400, "Assign a technician before marking this order dispatched. The technician work order must be created at dispatch.");
  }
  if (action === "dispatch" && linkedTaskBeforeAction && ["completed", "failed"].includes(String(linkedTaskBeforeAction.status || "").toLowerCase())) {
    throw new HttpError(409, `Order ${order.orderCode} has a ${linkedTaskBeforeAction.status} technician task and cannot be dispatched again.`);
  }
  if (action === "dispatch" && linkedTaskBeforeAction?.payload?.visitAttempt?.awaitingAdmin) {
    throw new HttpError(409, 'Use Visit follow-up to confirm the next visit before dispatching this order.');
  }
  if (action === "dispatch" && linkedTaskBeforeAction && !["pending", "accepted", "on-the-way", "arrived", "installing", "rescheduled", "in-progress"].includes(String(linkedTaskBeforeAction.status || "").toLowerCase())) {
    throw new HttpError(409, `The linked ${linkedTaskBeforeAction.status} technician work order cannot be dispatched.`);
  }
  const deliveryStatus = String(order.deliveryStatus || "").trim().toLowerCase().replace(/[_-]+/g, " ");
  const dispatchAlreadyStarted = Boolean(order.dispatchedAt) || ["dispatched", "out for delivery", "arrived", "installing", "completed"].includes(deliveryStatus);
  if (action === "dispatch" && order.workflowStatus === "to_dispatch" && dispatchAlreadyStarted) {
    throw new HttpError(409, `Order ${order.orderCode} is already dispatched and is in technician fulfillment.`);
  }
  const requestedInstallationDate = options.installationDate || options.estimatedArrival;
  if (action === "approve" && requestedInstallationDate) {
    const dateError = getWorkOrderAppointmentError(requestedInstallationDate, "", "Installation date");
    if (dateError) throw new HttpError(400, dateError);
  }
  if (action === "dispatch") {
    const scheduledDate = String(requestedInstallationDate || order.installationDate || order.estimatedDelivery || "").trim();
    const timeSlot = String(options.timeSlot || order.installationTimeSlot || "").trim();
    if (!scheduledDate || scheduledDate.toLowerCase() === "tbd" || !timeSlot || timeSlot.toLowerCase() === "tbd") {
      throw new HttpError(400, "Choose an installation date and time slot before dispatching this order.");
    }
    const appointmentError = getWorkOrderAppointmentError(scheduledDate, timeSlot, "Installation date");
    if (appointmentError) throw new HttpError(400, appointmentError);
    await assertNoTaskScheduleConflict({
      scheduledDate,
      timeSlot,
      participantIds: [assignment.assignedTechnicianId],
      excludeTaskId: linkedTaskBeforeAction?._id,
    });
  }
  if (action === "cancel" && dispatchAlreadyStarted) {
    throw new HttpError(409, `Order ${order.orderCode} can no longer be cancelled because technician fulfillment has started.`);
  }

  if (action === "dispatch" && order.stockReservationStatus === "pending") {
    // COD inventory is deducted only at the moment the order is dispatched.
    // This also assigns the serial/QR units needed by the technician task.
    await reReserveReleasedOrderInventory(order);
  }

  order.workflowStatus = config.to;
  order.status = isCod && action !== "cancel" ? (hasCodCollection(order) ? "paid" : "pending") : config.status;
  order.deliveryStatus = config.deliveryStatus || order.deliveryStatus;
  if (action === "approve") {
    appendFulfillmentEvent(order, "confirmed", "Order approved");
    appendFulfillmentEvent(order, "preparing", "Preparing your assigned unit");
  }
  if (action === "dispatch") {
    order.dispatchedAt = order.dispatchedAt || new Date();
    order.dispatchedBy = options.actorUserId || null;
    appendFulfillmentEvent(order, "dispatched", "Order dispatched to the technician");
  }
  if (action === "complete") appendFulfillmentEvent(order, "completed", "Installation completed");
  if (assignment.assignedTechnicianId) {
    order.assignedTechnicianId = assignment.assignedTechnicianId;
  }
  if (assignment.assignedTechnicianName || options.assignedTechnician) {
    order.assignedTechnician =
      assignment.assignedTechnicianName ||
      String(options.assignedTechnician || "").trim();
  }
  const synchronizedInstallationDate = String(options.installationDate || options.estimatedArrival || "").trim();
  if (synchronizedInstallationDate && ["approve", "dispatch"].includes(action)) {
    order.installationDate = synchronizedInstallationDate;
    order.estimatedArrival = synchronizedInstallationDate;
    order.estimatedDelivery = synchronizedInstallationDate;
    options.installationDate = synchronizedInstallationDate;
    options.estimatedArrival = synchronizedInstallationDate;
  } else {
    if (options.estimatedArrival) order.estimatedArrival = options.estimatedArrival;
    if (options.installationDate) order.installationDate = options.installationDate;
  }
  if (options.timeSlot) order.installationTimeSlot = options.timeSlot;
  if (action === "cancel") {
    order.cancelledAt = new Date();
    order.cancellationReason = String(options.cancellationReason || "").trim();
    appendFulfillmentEvent(order, "cancelled", order.cancellationReason || "Order cancelled");
    if (
      ["paymongo", "xendit"].includes(String(order.paymentProvider || "").toLowerCase()) &&
      String(order.paymentStatus || "").toLowerCase() === "paid"
    ) {
      order.refundReview = {
        required: true,
        status: "needs_review",
        reason:
          order.cancellationReason ||
          `Paid online order ${order.orderCode} was cancelled and needs manual refund review.`,
        markedAt: new Date(),
      };
    }
  }

  await order.save();
  await updateSerialUnitsForOrder(order, order.workflowStatus);
  if (action === "cancel") {
    await releaseOrderInventoryOnce(order, order.cancellationReason);
    await order.save();
    await Task.updateMany(
      {
        // Cancellation is terminal. Never reopen completed/cancelled history.
        status: { $nin: ["completed", "cancelled"] },
        $or: [
          { "payload.orderId": String(order._id || order.id || "") },
          { "payload.orderCode": order.orderCode },
        ],
      },
      {
        $set: {
          status: "cancelled",
          "payload.status": "cancelled",
          "payload.cancelledByOrder": true,
          "payload.updatedAt": new Date().toISOString(),
        },
      },
    );
  }
  if (action === "complete") {
    order.stockReservationStatus = "consumed";
    order.stockReleasedAt = null;
    await order.save();
  }
  if (action === "dispatch" || (action === "approve" && assignment.assignedTechnicianId)) {
    await createTaskForOrder(order, {
      ...options,
      activate: action === "dispatch",
      assignedTechnicianId: assignment.assignedTechnicianId,
      assignedTechnicianName: assignment.assignedTechnicianName,
    });
  }

  if (options.actorUserId && mongoose.Types.ObjectId.isValid(String(options.actorUserId))) {
    await AuditLog.create({
      action: "order_lifecycle_updated",
      user: options.actorUserId,
      branch: order.stockSourceBranch || order.customerBranch || "",
      entityType: "order",
      entityId: order._id,
      changeDetails: {
        before: { workflowStatus: options.previousWorkflowStatus, assignedTechnicianId: options.previousTechnicianId || "" },
        after: { workflowStatus: order.workflowStatus, deliveryStatus: order.deliveryStatus, assignedTechnicianId: order.assignedTechnicianId || "", dispatchedAt: order.dispatchedAt || null },
      },
      description: `${action} order ${order.orderCode}; technician task synchronized.`,
    });
  }

  await createOrderNotification({
    customerId: order.customer,
    title: config.title,
    message:
      action === "approve" && order.assignedTechnician
        ? `${config.message(order.orderCode)} Technician assigned: ${order.assignedTechnician}.`
        : action === "cancel" && order.refundReview?.required
          ? `${config.message(order.orderCode)} Your paid order is marked for refund review.`
          : `${config.message(order.orderCode)}${[order.installationDate || order.estimatedArrival, order.installationTimeSlot].filter(Boolean).length ? ` Scheduled arrival: ${[order.installationDate || order.estimatedArrival, order.installationTimeSlot].filter(Boolean).join(" · ")}.` : ""}`,
  });
};

const approveOrder = async (req, res) => {
  if (!["admin", "superadmin"].includes(req.authUser.role)) {
    return res.status(403).json({ message: "Forbidden" });
  }

  const { orderId } = req.params;
  const {
    assignedTechnician,
    assignedTechnicianId = "",
    assignedTechnicianName = "",
    estimatedArrival,
    installationDate,
    timeSlot = "",
  } =
    req.body || {};

  const order = await getOrderForAdminAction(req, orderId);
  if (!order) {
    return res.status(404).json({ message: "Order not found" });
  }

  try {
    await applyOrderLifecycleAction(order, "approve", {
      assignedTechnician,
      assignedTechnicianId,
      assignedTechnicianName,
      estimatedArrival,
      installationDate,
      timeSlot,
      actorUserId: req.authUser._id,
      previousWorkflowStatus: order.workflowStatus,
      previousTechnicianId: order.assignedTechnicianId,
    });
  } catch (error) {
    if (error instanceof HttpError) {
      return res.status(error.status).json({ message: error.message });
    }
    throw error;
  }

  const [hydratedOrder] = await hydrateOrdersWithInventoryQrCodes([order]);
  return res.json({ order: hydratedOrder });
};

const listMyOrders = async (req, res) => {
  res.set("Cache-Control", "no-store");
  // Enforce checkout expiry when the customer returns to Orders. This is lazy
  // expiry: Vercel Hobby has no frequent scheduler, so the provider session is
  // closed on the next order refresh after its 30-minute deadline.
  const now = new Date();
  const expiryRetryBefore = new Date(now.getTime() - PAYMONGO_EXPIRY_RECHECK_MS);
  const legacyExpiryCutoff = Math.floor((now.getTime() - PAYMONGO_CHECKOUT_TIMEOUT_MS) / 1000);
  const dueCheckouts = await Order.find({
    customer: req.authUser._id,
    paymentProvider: "paymongo",
    paymentStatus: { $in: ["pending", "failed", "cancelled"] },
    workflowStatus: "to_pay",
    "paymongo.checkoutSessionId": { $type: "string", $ne: "" },
    "paymongo.retryInProgress": { $ne: true },
    $and: [
      { $or: [
        { "paymongo.lastExpirationCheckAt": null },
        { "paymongo.lastExpirationCheckAt": { $lte: expiryRetryBefore } },
      ] },
      { $or: [
        { "paymongo.checkoutExpiresAt": { $lte: now } },
        {
          "paymongo.checkoutExpiresAt": null,
          "paymongo.raw.data.attributes.created_at": { $lte: legacyExpiryCutoff },
        },
      ] },
    ],
  })
    .select("_id customer paymentProvider paymentStatus workflowStatus paymongo.checkoutSessionId paymongo.checkoutUrl paymongo.checkoutExpiresAt paymongo.lastExpirationCheckAt paymongo.retryInProgress paymongo.raw")
    .sort({ "paymongo.checkoutExpiresAt": 1, createdAt: 1 })
    .limit(8)
    .lean();
  await Promise.all(dueCheckouts.map((order) => expireAbandonedCheckoutIfDue(order, now)));

  const requestedPage = Number(req.query?.page);
  const page = Number.isFinite(requestedPage) ? Math.max(1, Math.floor(requestedPage)) : 1;
  const requestedLimit = Number(req.query?.limit);
  const limit = Number.isFinite(requestedLimit)
    ? Math.min(Math.max(Math.floor(requestedLimit), 1), 200)
    : 100;
  // Customer Home and My Orders do not use PayMongo's raw provider payload or
  // payment-proof image bytes. Loading those fields and every linked Task made
  // /orders/me exceed Vercel's 30-second runtime while the other customer
  // endpoints remained healthy.
  const filter = require("../domain/customerOrderFilters").buildCustomerOrderFilter(req.authUser._id, req.query);
  const sort = req.query?.sort === "updated" ? { updatedAt: -1, createdAt: -1 } : { createdAt: -1 };
  const [orders, total] = await Promise.all([Order.find(filter)
    .select("-paymongo.raw -proofOfPayment.imageUrl")
    .sort(sort)
    .skip((page - 1) * limit)
    .limit(limit)
    .lean(), Order.countDocuments(filter)]);
  const hydratedOrders = await hydrateOrdersWithInventoryQrCodes(orders, {
    includeTaskDetails: false,
  });
  // Keep list responses consistent with order details and payment verification.
  // A cancelled, unpaid order is terminal even if its historical provider
  // attempt remains stored as pending for reconciliation.
  const customerOrders = hydratedOrders.map((order) => {
    const paymentStatus = resolveOrderPaymentStatus(order);
    return {
      ...order,
      paymentStatus,
      ...(order.receipt ? { receipt: { ...order.receipt, paymentStatus } } : {}),
    };
  });

  return res.json({ orders: customerOrders, pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) } });
};

const getMyOrderById = async (req, res) => {
  const { orderId } = req.params;
  const conditions = [{ orderCode: orderId }];
  if (mongoose.Types.ObjectId.isValid(orderId)) conditions.unshift({ _id: orderId });
  const order = await Order.findOne({
    $or: conditions,
    customer: req.authUser._id,
  });

  if (!order) {
    return res.status(404).json({ message: "Order not found" });
  }

  const [hydratedOrder] = await hydrateOrdersWithInventoryQrCodes([order]);
  return res.json({ order: hydratedOrder });
};

const getOrderByIdForAdmin = async (req, res) => {
  if (!["admin", "superadmin"].includes(req.authUser.role)) {
    return res.status(403).json({ message: "Forbidden" });
  }

  const order = await getOrderForAdminAction(req, req.params.orderId);
  if (!order) {
    return res.status(404).json({ message: "Order not found" });
  }

  const [hydratedOrder] = await hydrateOrdersWithInventoryQrCodes([order]);
  return res.json({ order: hydratedOrder });
};

const getMyOrderSummary = async (req, res) => {
  const summary = {
    toPay: 0,
    toDeliver: 0,
    toDispatch: 0,
    toInstall: 0,
    forRescheduling: 0,
    complete: 0,
    cancelled: 0,
  };

  // The dashboard only needs seven counters. Group in MongoDB instead of
  // transferring every historic order, item, receipt and payment payload.
  const counts = await Order.aggregate([
    { $match: { customer: req.authUser._id } },
    { $group: { _id: "$workflowStatus", count: { $sum: 1 } } },
  ]);
  const summaryKeyByStatus = {
    to_pay: "toPay",
    to_deliver: "toDeliver",
    to_dispatch: "toDispatch",
    to_install: "toInstall",
    for_rescheduling: "forRescheduling",
    complete: "complete",
    cancelled: "cancelled",
  };
  counts.forEach(({ _id: status, count }) => {
    const key = summaryKeyByStatus[status];
    if (key) summary[key] = Number(count || 0);
  });

  return res.json({ summary });
};

const listOrdersForAdmin = async (req, res) => {
  if (!["admin", "superadmin"].includes(req.authUser.role)) {
    return res.status(403).json({ message: "Forbidden" });
  }

  const query = {};
  if (req.authUser.role !== "superadmin" && req.activeBranch) {
    query.$or = [
      { customerBranch: req.activeBranch },
      { stockSourceBranch: req.activeBranch },
    ];
  }

  // The notification bell only needs a count. Do not repeatedly hydrate every
  // invoice, task, inventory serial, and customer record just to show it.
  if (String(req.query?.summary || "").toLowerCase() === "alerts") {
    const overdueBefore = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const [summary] = await Order.aggregate([
      {
        $match: {
          ...query,
          createdAt: { $lt: overdueBefore },
          workflowStatus: { $nin: ["complete", "cancelled"] },
        },
      },
      { $count: "pendingOrders" },
    ]);
    return res.json({
      summary: { pendingOrders: Number(summary?.pendingOrders || 0) },
    });
  }

  const compactView = String(req.query?.view || "").toLowerCase() === "compact";
  if (compactView) {
    const requestedLimit = Number(req.query?.limit);
    const limit = Number.isFinite(requestedLimit)
      ? Math.min(Math.max(Math.floor(requestedLimit), 1), 500)
      : 200;
    // Read-only sales and alert screens do not display QR assignments,
    // addresses, receipts, provider responses or fulfillment timelines.
    // Skip inventory hydration and return only the fields they render.
    const orders = await Order.find(query)
      .select([
        "orderCode",
        "customerName",
        "items.name",
        "items.quantity",
        "paymentMethod",
        "paymentStatus",
        "workflowStatus",
        "totalAmount",
        "customerBranch",
        "stockSourceBranch",
        "createdAt",
        "updatedAt",
      ].join(" "))
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();
    return res.json({
      orders: orders.map(orderToResponse),
      compact: true,
      limit,
    });
  }

  // The provider's raw checkout payload is only needed on an order detail or
  // payment verification call. Excluding it from the list keeps a single
  // PayMongo test checkout from inflating every Admin synchronization read.
  const orders = await Order.find(query)
    .select("-paymongo.raw -proofOfPayment.imageUrl")
    .sort({ createdAt: -1 })
    .lean();
  // Admin Services obtains the richer task cards from /tasks.  Skipping that
  // duplicate task lookup here keeps simultaneous admin sessions responsive.
  const hydratedOrders = await hydrateOrdersWithInventoryQrCodes(orders, {
    includeTaskDetails: false,
  });
  return res.json({
    orders: hydratedOrders,
    paymentGateway: getPaymongoRuntimeStatus(),
  });
};

const processOrder = async (req, res) => {
  if (!["admin", "superadmin"].includes(req.authUser.role)) {
    return res.status(403).json({ message: "Forbidden" });
  }
  const { orderId } = req.params;
  const {
    action = "approve",
    assignedTechnicianId = "",
    assignedTechnicianName = "",
    assignedTechnician = "",
    estimatedArrival = "",
    installationDate = "",
    timeSlot = "",
    cancellationReason = "",
  } = req.body || {};
  const normalizedAction = String(action || "").trim().toLowerCase();
  const order = await getOrderForAdminAction(req, orderId);
  if (!order) {
    return res.status(404).json({ message: "Order not found" });
  }

  try {
    await applyOrderLifecycleAction(order, normalizedAction, {
      assignedTechnicianId,
      assignedTechnicianName,
      assignedTechnician,
      estimatedArrival,
      installationDate,
      timeSlot,
      cancellationReason,
      actorUserId: req.authUser._id,
      previousWorkflowStatus: order.workflowStatus,
      previousTechnicianId: order.assignedTechnicianId,
    });
  } catch (error) {
    if (error instanceof HttpError) {
      return res.status(error.status).json({ message: error.message });
    }
    throw error;
  }

  const [hydratedOrder] = await hydrateOrdersWithInventoryQrCodes([order]);
  return res.json({ order: hydratedOrder });
};

const recoverOrder = async (req, res) => {
  if (!["admin", "superadmin"].includes(req.authUser.role)) {
    return res.status(403).json({ message: "Forbidden" });
  }

  const order = await getOrderForAdminAction(req, req.params.orderId);
  if (!order) {
    return res.status(404).json({ message: "Order not found" });
  }

  const action = String(req.body?.action || "").trim().toLowerCase();
  const form = req.body || {};
  const synchronizedDate = form.installationDate || form.estimatedArrival || order.installationDate || order.estimatedArrival || "";
  if (['recreate_task', 'assign_technician'].includes(action) && !['complete', 'cancelled'].includes(order.workflowStatus)) {
    const pendingTask = await findLinkedTaskForOrder(order);
    if (pendingTask?.payload?.visitAttempt?.awaitingAdmin) return res.status(409).json({ message: 'Use Visit follow-up to confirm the next visit before changing this assignment.' });
    const dateError = getWorkOrderAppointmentError(synchronizedDate || order.estimatedDelivery, form.timeSlot || order.installationTimeSlot, "Installation date");
    if (dateError) return res.status(400).json({ message: dateError });
  }

  // Recovery must not revive cancelled orders or touch their released stock.
  if (order.workflowStatus === "cancelled") {
    return res.status(409).json({ message: "Cancelled orders are locked. Create a new order if fulfillment is still needed." });
  }

  if (action === "recreate_task") {
    if (order.workflowStatus === "complete") {
      return res.status(409).json({ message: "Completed orders cannot recreate technician work. Existing history is preserved." });
    }
    const technician = await resolveTechnicianAssignment({
      branch: order.stockSourceBranch || order.customerBranch || "",
      assignedTechnicianId: form.assignedTechnicianId || "",
      assignedTechnicianName: form.assignedTechnicianName || order.assignedTechnician || "",
    });
    if (!technician.assignedTechnicianId) {
      return res.status(400).json({ message: "Select one technician before recreating this work order." });
    }
    const task = await createTaskForOrder(order, {
      assignedTechnicianId: technician.assignedTechnicianId,
      assignedTechnicianName: technician.assignedTechnicianName,
      estimatedArrival: synchronizedDate,
      installationDate: synchronizedDate,
      timeSlot: form.timeSlot || "",
      forceRefreshTask: true,
    });
    order.assignedTechnicianId = technician.assignedTechnicianId;
    order.assignedTechnician = technician.assignedTechnicianName;
    if (synchronizedDate) {
      order.estimatedArrival = synchronizedDate;
      order.estimatedDelivery = synchronizedDate;
      order.installationDate = synchronizedDate;
    }
    if (form.timeSlot) order.installationTimeSlot = form.timeSlot;
    await order.save();
    const [hydratedOrder] = await hydrateOrdersWithInventoryQrCodes([order]);
    return res.json({
      message: `Technician task synced for ${order.orderCode}.`,
      order: hydratedOrder,
      task,
    });
  }

  if (action === "assign_technician") {
    const technician = await resolveTechnicianAssignment({
      branch: order.stockSourceBranch || order.customerBranch || "",
      assignedTechnicianId: form.assignedTechnicianId || "",
      assignedTechnicianName: form.assignedTechnicianName || "",
    });
    if (!technician.assignedTechnicianId) {
      return res.status(400).json({ message: "Select a technician before assigning this work order." });
    }
    if (["complete", "cancelled"].includes(order.workflowStatus)) {
      return res.status(409).json({ message: `Cannot change the technician for a ${workflowLabel(order.workflowStatus)} order.` });
    }

    order.assignedTechnicianId = technician.assignedTechnicianId;
    order.assignedTechnician = technician.assignedTechnicianName;
    if (synchronizedDate) {
      order.estimatedArrival = synchronizedDate;
      order.estimatedDelivery = synchronizedDate;
      order.installationDate = synchronizedDate;
    }
    if (form.timeSlot) order.installationTimeSlot = form.timeSlot;

    const task = await createTaskForOrder(order, {
      assignedTechnicianId: technician.assignedTechnicianId,
      assignedTechnicianName: technician.assignedTechnicianName,
      estimatedArrival: synchronizedDate,
      installationDate: synchronizedDate,
      timeSlot: form.timeSlot || order.installationTimeSlot || "",
      forceRefreshTask: true,
    });
    // Create or validate the linked work order before persisting the order
    // assignment. A scheduling conflict must leave both records unchanged.
    await order.save();
    const [hydratedOrder] = await hydrateOrdersWithInventoryQrCodes([order]);
    return res.json({
      message: `${technician.assignedTechnicianName} is assigned to ${order.orderCode}. The work order is now in their My Work list.`,
      order: hydratedOrder,
      task,
    });
  }

  if (action === "sync_installed_units") {
    const linkedTask = await findLinkedTaskForOrder(order);
    if (!linkedTask) {
      return res.status(404).json({
        message: `Order ${order.orderCode} has no linked technician task to sync from.`,
      });
    }
    if (String(linkedTask.status || "").toLowerCase() !== "completed") {
      return res.status(409).json({
        message: `Complete technician task ${linkedTask.taskCode || linkedTask.id} before syncing installed customer units.`,
      });
    }

    const installedUnits = await syncInstalledUnitsFromTask(linkedTask);
    await updateSerialUnitsForOrder(order, "complete");
    order.workflowStatus = "complete";
    order.status = isCodOrder(order) && !hasCodCollection(order) ? "pending" : "paid";
    order.stockReservationStatus = "consumed";
    order.stockReleasedAt = null;
    await order.save();
    const [hydratedOrder] = await hydrateOrdersWithInventoryQrCodes([order]);
    return res.json({
      message: `Synced ${installedUnits.length} installed customer unit(s) for ${order.orderCode}.`,
      order: hydratedOrder,
      installedUnits,
    });
  }

  return res.status(400).json({
    message: "Recovery action must be assign_technician, recreate_task, or sync_installed_units.",
  });
};

const updateRefundReview = async (req, res) => {
  if (!["admin", "superadmin"].includes(req.authUser.role)) {
    return res.status(403).json({ message: "Forbidden" });
  }

  const order = await getOrderForAdminAction(req, req.params.orderId);
  if (!order) {
    return res.status(404).json({ message: "Order not found" });
  }

  const existingReview = order.refundReview?.toObject?.() || order.refundReview || {};
  const isPaidPaymongoCancellation =
    ["paymongo", "xendit"].includes(String(order.paymentProvider || "").toLowerCase()) &&
    String(order.paymentStatus || "").toLowerCase() === "paid" &&
    String(order.workflowStatus || "").toLowerCase() === "cancelled";
  if (!existingReview.required && !isPaidPaymongoCancellation) {
    return res.status(409).json({ message: "This order does not require online payment refund review." });
  }

  const nextStatus = String(req.body?.status || req.body?.action || "").trim().toLowerCase();
  if (!["reviewed", "completed"].includes(nextStatus)) {
    return res.status(400).json({ message: "Refund review status must be reviewed or completed." });
  }

  const reviewerName = getUserDisplayName(req.authUser) || req.authUser.email || "Admin";
  const now = new Date();
  const note = String(req.body?.note || "").trim();
  const before = {
    required: Boolean(existingReview.required),
    status: existingReview.status || "none",
    note: existingReview.note || "",
  };

  order.refundReview = {
    ...existingReview,
    required: true,
    status: nextStatus,
    reason:
      existingReview.reason ||
      order.cancellationReason ||
      `Paid online order ${order.orderCode} was cancelled and needs manual refund review.`,
    markedAt: existingReview.markedAt || now,
    note: note || existingReview.note || "",
    reviewedBy: existingReview.reviewedBy || req.authUser._id,
    reviewedByName: existingReview.reviewedByName || reviewerName,
    reviewedAt: existingReview.reviewedAt || now,
    completedBy: nextStatus === "completed" ? req.authUser._id : existingReview.completedBy || null,
    completedByName: nextStatus === "completed" ? reviewerName : existingReview.completedByName || "",
    completedAt: nextStatus === "completed" ? now : existingReview.completedAt || null,
  };
  if (nextStatus === "completed" && order.cancellationRequest?.requested) {
    order.cancellationRequest = {
      ...(order.cancellationRequest?.toObject?.() || order.cancellationRequest || {}),
      status: "approved",
      resolvedAt: now,
      resolvedBy: req.authUser._id,
      resolvedByName: reviewerName,
    };
  }

  await order.save();

  try {
    await AuditLog.create({
      action: "order_refund_review_updated",
      user: req.authUser._id,
      branch: req.activeBranch || order.stockSourceBranch || order.customerBranch || "",
      entityType: "order",
      entityId: order._id,
      changeDetails: {
        before,
        after: {
          required: true,
          status: nextStatus,
          note: order.refundReview.note || "",
        },
      },
      description: `Refund review for ${order.orderCode} marked ${nextStatus}.`,
      ipAddress: req.ip || "",
    });
  } catch (error) {
    console.warn("Failed to write refund review audit log:", error);
  }

  await createOrderNotification({
    customerId: order.customer,
    title: nextStatus === "completed" ? "Refund review completed" : "Refund review updated",
    message:
      nextStatus === "completed"
        ? `Refund review for order ${order.orderCode} has been completed.`
        : `Refund review for order ${order.orderCode} has been reviewed by admin.`,
  });

  const [hydratedOrder] = await hydrateOrdersWithInventoryQrCodes([order]);
  return res.json({ order: hydratedOrder });
};

const requestCustomerCancellation = async (req, res) => {
  const { orderId } = req.params;
  const conditions = [{ orderCode: orderId }];
  if (mongoose.Types.ObjectId.isValid(orderId)) conditions.unshift({ _id: orderId });
  const order = await Order.findOne({
    $or: conditions,
    customer: req.authUser._id,
  });
  if (!order) {
    return res.status(404).json({ message: "Order not found" });
  }

  if (order.workflowStatus === "cancelled") {
    const [hydratedOrder] = await hydrateOrdersWithInventoryQrCodes([order]);
    return res.json({ order: hydratedOrder, message: "Order is already cancelled." });
  }

  if (!["to_pay", "to_deliver"].includes(order.workflowStatus)) {
    return res.status(409).json({
      message: "This order can no longer be cancelled from the customer app because it is already dispatched or completed.",
    });
  }

  const existingRequest = order.cancellationRequest?.toObject?.() || order.cancellationRequest || {};
  if (existingRequest.requested && existingRequest.status === "requested") {
    const [hydratedOrder] = await hydrateOrdersWithInventoryQrCodes([order]);
    return res.json({ order: hydratedOrder, message: "Cancellation request is already pending." });
  }

  const reason = String(req.body?.reason || "").trim() || "Customer requested cancellation.";
  const requesterName = getUserDisplayName(req.authUser) || req.authUser.email || "Customer";
  const isPaidPaymongo =
    ["paymongo", "xendit"].includes(String(order.paymentProvider || "").toLowerCase()) &&
    String(order.paymentStatus || "").toLowerCase() === "paid";
  const now = new Date();

  order.cancellationRequest = {
    requested: true,
    status: isPaidPaymongo ? "requested" : "approved",
    reason,
    requestedAt: existingRequest.requestedAt || now,
    requestedBy: req.authUser._id,
    requestedByName: requesterName,
    resolvedAt: isPaidPaymongo ? null : now,
    resolvedBy: isPaidPaymongo ? null : req.authUser._id,
    resolvedByName: isPaidPaymongo ? "" : requesterName,
  };

  try {
    await applyOrderLifecycleAction(order, "cancel", {
      cancellationReason: reason,
    });
  } catch (error) {
    if (error instanceof HttpError) {
      return res.status(error.status).json({ message: error.message });
    }
    throw error;
  }

  try {
    await AuditLog.create({
      action: "order_cancellation_requested",
      user: req.authUser._id,
      branch: order.stockSourceBranch || order.customerBranch || "",
      entityType: "order",
      entityId: order._id,
      changeDetails: {
        before: {
          workflowStatus: "to_pay/to_deliver",
          cancellationRequest: existingRequest.status || "none",
        },
        after: {
          workflowStatus: order.workflowStatus,
          cancellationRequest: order.cancellationRequest?.status || "requested",
          refundReview: order.refundReview?.status || "none",
        },
      },
      description: `${requesterName} requested cancellation for ${order.orderCode}.`,
      ipAddress: req.ip || "",
    });
  } catch (error) {
    console.warn("Failed to write cancellation request audit log:", error);
  }

  await createStaffOrderNotification({
    order,
    title: isPaidPaymongo ? "Refund review requested" : "Order cancelled by customer",
    message: isPaidPaymongo
      ? `Customer requested cancellation/refund for paid online order ${order.orderCode}.`
      : `Customer cancelled order ${order.orderCode}.`,
  });

  const [hydratedOrder] = await hydrateOrdersWithInventoryQrCodes([order]);
  return res.json({
    order: hydratedOrder,
    message: isPaidPaymongo
      ? "Cancellation was submitted. Your paid order is now waiting for refund review."
      : "Order cancelled successfully.",
  });
};

const handlePaymongoWebhook = async (req, res) => {
  try {
    verifyPaymongoWebhookSignature(req);
    const event = extractPaymongoEvent(req.body || {});
    const order = await findOrderForPaymongoEvent(event);
    if (!order) {
      console.warn("PayMongo webhook did not match an order", {
        eventType: event.eventType,
        resourceId: event.resourceId,
        orderCode: event.orderCode,
      });
      return res.json({ received: true, matched: false });
    }

    await applyPaymongoEventToOrder(order, event, req.body || {});
    return res.json({ received: true, matched: true, orderCode: order.orderCode });
  } catch (error) {
    console.error("Failed to process PayMongo webhook:", error);
    if (error instanceof HttpError) {
      return res.status(error.status || 400).json({ message: error.message });
    }
    return res.status(500).json({ message: "Unable to process PayMongo webhook." });
  }
};

const handleXenditWebhook = async (req, res) => {
  try {
    verifyXenditWebhookToken(
      req.get?.("x-callback-token") || req.headers?.["x-callback-token"] || "",
    );
    const webhook = req.body || {};
    const eventType = String(webhook.event || webhook.event_type || "").toLowerCase();
    if (!["payment_session.completed", "payment_session.expired"].includes(eventType)) {
      return res.json({ received: true, ignored: true });
    }

    const webhookEvent = buildEventFromXenditSession(webhook, webhook);
    if (!webhookEvent.sessionId) return res.json({ received: true, matched: false });
    let order = await findOrderForXenditEvent(webhookEvent);
    if (!order || String(order.paymentProvider || "").toLowerCase() !== "xendit") {
      return res.json({ received: true, matched: false });
    }

    const session = await getPaymentSession(webhookEvent.sessionId);
    const event = buildEventFromXenditSession(session, webhook);
    if (
      String(order.xendit?.paymentSessionId || "") !== event.sessionId ||
      (webhookEvent.referenceId && webhookEvent.referenceId !== String(order.orderCode || ""))
    ) {
      return res.json({ received: true, matched: false });
    }
    order = await applyXenditEventToOrder(order, event, session);
    return res.json({ received: true, matched: true, orderCode: order?.orderCode || "" });
  } catch (error) {
    console.error("Failed to process Xendit webhook:", error);
    if (error instanceof HttpError || error instanceof XenditError) {
      return res.status(error.status || 400).json({ message: error.message });
    }
    return res.status(500).json({ message: "Unable to process Xendit webhook." });
  }
};

const escapeHtml = (value = "") =>
  String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const handlePaymongoReturn = async (req, res) => {
  const orderId = String(req.params.orderId || "").trim();
  const paymentState =
    String(req.query.payment || "").toLowerCase() === "cancelled"
      ? "cancelled"
      : "success";
  const target = normalizePaymentReturnTarget(req.query.target);
  const webUrl = `${envFrontendUrl()}/order-confirmation/${encodeURIComponent(orderId)}?payment=${encodeURIComponent(paymentState)}`;

  if (target !== "mobile") {
    return res.redirect(302, webUrl);
  }

  const appUrl = mobileDeepLinkForOrder(orderId, paymentState);
  const nonce = crypto.randomBytes(18).toString("base64");
  return res
    .status(200)
    .set("Content-Type", "text/html; charset=utf-8")
    .set("Cache-Control", "no-store")
    .set("Content-Security-Policy", `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`)
    .send(`<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Returning to Coldair</title>
  <style nonce="${nonce}">
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; font-family: Arial, sans-serif; background: #f8fafc; color: #0f172a; }
    main { width: min(420px, calc(100% - 32px)); background: #fff; border: 1px solid #e2e8f0; border-radius: 18px; padding: 28px; box-shadow: 0 18px 45px rgba(15,23,42,.12); text-align: center; }
    a { display: inline-block; margin-top: 18px; padding: 12px 18px; border-radius: 12px; background: #2563eb; color: #fff; text-decoration: none; font-weight: 800; }
    p { color: #64748b; line-height: 1.5; }
  </style>
</head>
<body>
  <main>
    <h1>Returning to Coldair</h1>
    <p>Your payment page is sending you back to the app. If it does not open automatically, tap the button below.</p>
    <a href="${escapeHtml(appUrl)}">Open Cold Air App</a>
    <p>This opens your installed Cold Air app. Payment status will be verified securely in the app.</p>
    <p>If the app is not installed, you can <a href="${escapeHtml(webUrl)}">View order on website</a>.</p>
  </main>
  <script nonce="${nonce}">
    var appUrl = ${JSON.stringify(appUrl)};
    setTimeout(function () { window.location.href = appUrl; }, 250);
  </script>
</body>
</html>`);
};

const syncXenditOrderFromProvider = async (order) => {
  const sessionId = String(order?.xendit?.paymentSessionId || "").trim();
  if (!sessionId) throw new HttpError(400, "Xendit payment session is not linked to this order.");
  const session = await getPaymentSession(sessionId);
  const event = buildEventFromXenditSession(session);
  if (event.sessionId && event.sessionId !== sessionId) {
    throw new HttpError(409, "Xendit returned a different payment session for this order.");
  }
  if (event.referenceId && event.referenceId !== String(order.orderCode || "")) {
    throw new HttpError(409, "Xendit payment reference does not match this order.");
  }
  if (event.metadata?.order_id && String(event.metadata.order_id) !== String(order._id)) {
    throw new HttpError(409, "Xendit payment session does not belong to this order.");
  }
  event.sessionId = event.sessionId || sessionId;
  order = await applyXenditEventToOrder(order, event, session);
  if (!event.status || !["COMPLETED", "EXPIRED"].includes(event.status)) {
    const expiresAt = xenditSessionData(session).expires_at;
    if (expiresAt && Number.isFinite(new Date(expiresAt).getTime())) {
      order.xendit.expiresAt = new Date(expiresAt);
    }
    order.xendit.raw = session;
    await order.save();
  }
  return { order, session, event };
};

const retryXenditCheckout = async (req, res, order) => {
  let retryClaim = null;
  let checkoutStarted = false;
  try {
    if (!isOnlinePaymentMethod(order.paymentMethod)) {
      return res.status(400).json({ message: "This order does not use Xendit checkout." });
    }
    if (order.paymentStatus === "paid" || order.status === "paid") {
      return res.status(409).json({ message: "This order is already paid." });
    }
    if (String(order.workflowStatus || "").toLowerCase() !== "to_pay") {
      return res.status(409).json({ message: "This order is no longer awaiting payment." });
    }

    if (order.xendit?.retryInProgress) {
      return res.status(409).json({ message: "A payment link is still being prepared. Try again shortly.", code: "ORDER_CHECKOUT_IN_PROGRESS" });
    }

    if (order.xendit?.paymentSessionId) {
      const synced = await syncXenditOrderFromProvider(order);
      order = synced.order;
      if (order.paymentStatus === "paid" || order.status === "paid") {
        return res.status(409).json({ message: "Payment status changed. Refresh your order before trying again.", code: "PAYMENT_RETRY_CHANGED" });
      }
      const providerStatus = String(synced.event.status || "").toUpperCase();
      if (["ACTIVE", "PENDING", "PROCESSING"].includes(providerStatus) && order.xendit?.checkoutUrl) {
        if (order.paymentStatus !== "pending") {
          order.paymentStatus = "pending";
          await order.save();
        }
        const [hydratedOrder] = await hydrateOrdersWithInventoryQrCodes([order]);
        const isGcash = String(order.paymentMethod || "").toLowerCase() === "gcash";
        return res.json({
          order: { ...hydratedOrder, paymentUrl: order.xendit.checkoutUrl },
          payment: {
            provider: "xendit",
            checkoutSessionId: order.xendit.paymentSessionId,
            checkoutUrl: order.xendit.checkoutUrl,
            status: String(synced.event.status || "ACTIVE").toLowerCase(),
          },
          paymentRetryCount: isGcash ? gcashPaymentAttemptCount(order) : 0,
          paymentRetriesRemaining: isGcash ? gcashPaymentAttemptsRemaining(order) : null,
          resumedCheckout: true,
        });
      }
    }

    const isGcash = String(order.paymentMethod || "").toLowerCase() === "gcash";
    const retryable = ["failed", "cancelled", "expired"].includes(String(order.paymentStatus || "").toLowerCase());
    if (!retryable) {
      return res.status(409).json({ message: "Payment is still pending. Wait for the payment result before trying again." });
    }
    if (isGcash && gcashRetryLimitReached(order)) {
      return res.status(409).json({ message: GCASH_PAYMENT_LIMIT_MESSAGE, code: "PAYMENT_RETRY_LIMIT_REACHED" });
    }

    const previousPaymentStatus = order.paymentStatus;
    const inventoryWasReleased = order.stockReservationStatus === "released";
    const retryStartedAt = new Date();
    const staleRetryStartedBefore = new Date(retryStartedAt.getTime() - 2 * 60 * 1000);
    order = await Order.findOneAndUpdate({
      _id: order._id,
      customer: req.authUser._id,
      paymentProvider: "xendit",
      workflowStatus: "to_pay",
      paymentStatus: { $in: ["failed", "cancelled", "expired"] },
      $and: [
        ...(isGcash ? [{ $or: [
          { "xendit.retryAttempts": { $lt: MAX_GCASH_PAYMENT_ATTEMPTS } },
          { "xendit.retryAttempts": { $exists: false } },
        ] }] : []),
        { $or: [
          { "xendit.retryInProgress": { $ne: true } },
          { "xendit.retryStartedAt": { $lt: staleRetryStartedBefore } },
        ] },
      ],
    }, {
      $set: {
        paymentStatus: "pending",
        "xendit.retryInProgress": true,
        "xendit.retryStartedAt": retryStartedAt,
      },
    }, { new: true });
    if (!order) {
      return res.status(409).json({ message: "Payment status changed. Refresh your order before trying again.", code: "PAYMENT_RETRY_CHANGED" });
    }
    retryClaim = { orderId: order._id, previousPaymentStatus, inventoryWasReleased, retryAttempts: Number(order.xendit?.retryAttempts || 0) };

    await reReserveReleasedOrderInventory(order);
    const checkout = await attachXenditCheckout(order, {
      req,
      retry: true,
      returnTarget: req.body?.paymentReturnTarget || req.body?.returnTarget || req.body?.clientType || req.body?.platform,
    });
    checkoutStarted = true;
    const [hydratedOrder] = await hydrateOrdersWithInventoryQrCodes([order]);
    return res.json({
      order: { ...hydratedOrder, paymentUrl: checkout.checkoutUrl },
      payment: {
        provider: "xendit",
        checkoutSessionId: checkout.id,
        checkoutUrl: checkout.checkoutUrl,
        status: checkout.status,
      },
      paymentRetryCount: isGcash ? gcashPaymentAttemptCount(order) : 0,
      paymentRetriesRemaining: isGcash ? gcashPaymentAttemptsRemaining(order) : null,
    });
  } catch (error) {
    console.error("Failed to retry Xendit checkout:", error);
    if (retryClaim && !checkoutStarted) {
      try {
        const claimedOrder = await Order.findById(retryClaim.orderId);
        if (claimedOrder) {
          if (retryClaim.inventoryWasReleased) {
            await releaseOrderInventoryOnce(claimedOrder, "Xendit retry could not be started.");
          }
          claimedOrder.paymentStatus = retryClaim.previousPaymentStatus;
          claimedOrder.xendit = {
            ...(claimedOrder.xendit?.toObject?.() || claimedOrder.xendit || {}),
            retryAttempts: retryClaim.retryAttempts,
            retryInProgress: false,
            retryStartedAt: null,
          };
          await claimedOrder.save();
        }
      } catch (restoreError) {
        console.error("Unable to restore failed Xendit retry state:", restoreError);
      }
    }
    if (error instanceof HttpError || error instanceof XenditError) {
      return res.status(error.status || 500).json({ message: error.message });
    }
    return res.status(500).json({ message: "Unable to start Xendit checkout." });
  }
};

const retryPaymongoCheckout = async (req, res) => {
  let retryClaim = null;
  let checkoutStarted = false;
  let reusableCheckout = null;
  try {
    let order = await Order.findOne({
      $or: [{ _id: req.params.orderId }, { orderCode: req.params.orderId }],
      customer: req.authUser._id,
    });
    if (!order) {
      return res.status(404).json({ message: "Order not found" });
    }
    if (String(order.paymentProvider || "").toLowerCase() === "xendit") {
      return retryXenditCheckout(req, res, order);
    }
    if (!isOnlinePaymentMethod(order.paymentMethod)) {
      return res.status(400).json({ message: "This order does not use PayMongo checkout." });
    }
    if (order.paymentStatus === "paid" || order.status === "paid") {
      return res.status(409).json({ message: "This order is already paid." });
    }
    if (String(order.workflowStatus || "").toLowerCase() !== "to_pay") {
      return res.status(409).json({ message: "This order is no longer awaiting payment." });
    }

    order = await expireAbandonedCheckoutIfDue(order);
    if (!order || order.paymentStatus === "paid" || order.status === "paid") {
      return res.status(409).json({ message: "Payment status changed. Refresh your order before trying again.", code: "PAYMENT_RETRY_CHANGED" });
    }
    if (String(order.workflowStatus || "").toLowerCase() !== "to_pay") {
      return res.status(409).json({ message: "This order is no longer awaiting payment." });
    }

    const isGcash = String(order.paymentMethod || "").toLowerCase() === "gcash";
    if (String(order.paymentStatus || "").toLowerCase() === "pending") {
      if (!order.paymongo?.retryInProgress && order.paymongo?.checkoutSessionId && order.paymongo?.checkoutUrl) {
        // Confirm provider state before returning the reusable URL. Expired
        // sessions are reconciled by the timeout check above.
        const session = await getCheckoutSession(order.paymongo.checkoutSessionId);
        if (checkoutSessionLooksPaid(session) || checkoutSessionLooksClosed(session)) {
          if (checkoutSessionLooksPaid(session)) assertPaymongoAmountMatchesOrder(order, session);
          await applyPaymongoEventToOrder(order, buildEventFromCheckoutSession(session), session);
          return res.status(409).json({ message: "Payment status changed. Refresh your order before trying again.", code: "PAYMENT_RETRY_CHANGED" });
        }
        if (checkoutHasPaymentInFlight(session)) {
          return res.status(409).json({ message: "A payment is still processing. Refresh the order and wait for its result before retrying.", code: "PAYMENT_RETRY_PROCESSING" });
        }
        const expiresAt = checkoutExpiryAt(order, session);
        if (expiresAt && expiresAt <= new Date()) {
          return res.status(409).json({ message: "The previous payment link is closing. Check the payment status before trying again.", code: "PAYMENT_CHECKOUT_EXPIRING" });
        }
        const latestOrder = await Order.findOne({ _id: order._id, customer: req.authUser._id });
        if (!latestOrder || String(latestOrder.workflowStatus || "").toLowerCase() !== "to_pay" ||
            String(latestOrder.paymentStatus || "").toLowerCase() !== "pending" ||
            String(latestOrder.paymongo?.checkoutSessionId || "") !== String(order.paymongo.checkoutSessionId) ||
            latestOrder.paymongo?.retryInProgress || !latestOrder.paymongo?.checkoutUrl) {
          return res.status(409).json({ message: "Payment status changed. Refresh your order before trying again.", code: "PAYMENT_RETRY_CHANGED" });
        }
        const [hydratedOrder] = await hydrateOrdersWithInventoryQrCodes([latestOrder]);
        return res.json({
          order: { ...hydratedOrder, paymentUrl: latestOrder.paymongo.checkoutUrl },
          payment: {
            provider: "paymongo",
            checkoutSessionId: latestOrder.paymongo.checkoutSessionId,
            checkoutUrl: latestOrder.paymongo.checkoutUrl,
            status: session?.data?.attributes?.status || "active",
          },
          paymentRetryCount: isGcash ? gcashPaymentAttemptCount(latestOrder) : 0,
          paymentRetriesRemaining: isGcash ? gcashPaymentAttemptsRemaining(latestOrder) : null,
          resumedCheckout: true,
        });
      }
      return res.status(409).json({ message: "Payment is still pending. Wait for the payment result before trying again." });
    }
    const retryableStatus = isGcash
      ? gcashRetryableStatus(order.paymentStatus)
      : ["failed", "cancelled", "expired"].includes(
        String(order.paymentStatus || "").toLowerCase(),
      );
    if (!retryableStatus) {
      return res.status(409).json({ message: "Payment is still pending. Wait for the payment result before trying again." });
    }

    // A failed local payment attempt may still belong to an active PayMongo
    // Checkout Session. PayMongo supports further attempts inside that same
    // session, so reuse it instead of opening a second payable session.
    if (order.paymongo?.checkoutSessionId && order.paymongo?.checkoutUrl) {
      const priorSession = await getCheckoutSession(order.paymongo.checkoutSessionId);
      if (checkoutSessionLooksPaid(priorSession)) {
        assertPaymongoAmountMatchesOrder(order, priorSession);
        await applyPaymongoEventToOrder(order, buildEventFromCheckoutSession(priorSession), priorSession);
        return res.status(409).json({ message: "Payment status changed. Refresh your order before trying again.", code: "PAYMENT_RETRY_CHANGED" });
      }
      if (!checkoutSessionLooksClosed(priorSession)) {
        if (checkoutHasPaymentInFlight(priorSession)) {
          return res.status(409).json({ message: "A payment is still processing. Refresh the order and wait for its result before retrying.", code: "PAYMENT_RETRY_PROCESSING" });
        }
        const expiresAt = checkoutExpiryAt(order, priorSession);
        if (expiresAt && expiresAt <= new Date()) {
          return res.status(409).json({ message: "The previous payment link is closing. Check the payment status before trying again.", code: "PAYMENT_CHECKOUT_EXPIRING" });
        }
        reusableCheckout = priorSession;
      }
    }

    if (isGcash && !reusableCheckout && gcashRetryLimitReached(order)) {
      return res.status(409).json({
        message: GCASH_PAYMENT_LIMIT_MESSAGE,
        code: "PAYMENT_RETRY_LIMIT_REACHED",
      });
    }

    // Normalize legacy GCash orders whose original checkout session existed
    // while the stored counter still read zero. The next session is attempt 2.
    if (isGcash) {
      const storedAttempts = storedGcashPaymentAttemptCount(order);
      const effectiveAttempts = gcashPaymentAttemptCount(order);
      if (storedAttempts !== effectiveAttempts) {
        await Order.updateOne(
          { _id: order._id, customer: req.authUser._id },
          { $set: { "paymongo.retryAttempts": effectiveAttempts } },
        );
        order.paymongo = {
          ...(order.paymongo?.toObject?.() || order.paymongo || {}),
          retryAttempts: effectiveAttempts,
        };
      }
    }

    // Claim every retry atomically before touching stock or the provider.
    // Only GCash has a bounded attempt counter, but card/Maya retries must
    // also prevent two simultaneous checkout sessions.
    {
      const previousPaymentStatus = order.paymentStatus;
      const inventoryWasReleased = order.stockReservationStatus === "released";
      const retryStartedAt = new Date();
      const staleRetryStartedBefore = new Date(retryStartedAt.getTime() - 2 * 60 * 1000);
      order = await Order.findOneAndUpdate(
        {
          _id: order._id,
          customer: req.authUser._id,
          workflowStatus: "to_pay",
          paymentStatus: { $in: ["failed", "cancelled", "expired"] },
          $and: [
            ...(isGcash && !reusableCheckout ? [{
              $or: [
                { "paymongo.retryAttempts": { $lt: MAX_GCASH_PAYMENT_ATTEMPTS } },
                { "paymongo.retryAttempts": { $exists: false } },
              ],
            }] : []),
            {
              $or: [
                { "paymongo.retryInProgress": { $ne: true } },
                { "paymongo.retryStartedAt": { $lt: staleRetryStartedBefore } },
              ],
            },
          ],
        },
        {
          ...(isGcash && !reusableCheckout ? { $inc: { "paymongo.retryAttempts": 1 } } : {}),
          $set: {
            paymentStatus: "pending",
            "paymongo.retryInProgress": true,
            "paymongo.retryStartedAt": retryStartedAt,
          },
        },
        { new: true },
      );
      if (!order) {
        return res.status(409).json({
          message: "Payment status changed. Refresh your order before trying again.",
          code: "PAYMENT_RETRY_CHANGED",
        });
      }
      retryClaim = {
        orderId: order._id,
        isGcash: isGcash && !reusableCheckout,
        previousPaymentStatus,
        retryAttempts: Number(order.paymongo?.retryAttempts || 0),
        inventoryWasReleased,
      };
    }

    await reReserveReleasedOrderInventory(order);

    if (reusableCheckout) {
      order.paymentStatus = "pending";
      order.paymongo = {
        ...(order.paymongo?.toObject?.() || order.paymongo || {}),
        status: reusableCheckout?.data?.attributes?.status || "active",
        retryInProgress: false,
        retryStartedAt: null,
      };
      await order.save();
      const [hydratedOrder] = await hydrateOrdersWithInventoryQrCodes([order]);
      return res.json({
        order: { ...hydratedOrder, paymentUrl: order.paymongo.checkoutUrl },
        payment: {
          provider: "paymongo",
          checkoutSessionId: order.paymongo.checkoutSessionId,
          checkoutUrl: order.paymongo.checkoutUrl,
          status: order.paymongo.status,
        },
        paymentRetryCount: isGcash ? gcashPaymentAttemptCount(order) : 0,
        paymentRetriesRemaining: isGcash ? gcashPaymentAttemptsRemaining(order) : null,
        resumedCheckout: true,
      });
    }

    const checkout = await attachPaymongoCheckout(order, {
      req,
      returnTarget: req.body?.paymentReturnTarget || req.body?.returnTarget || req.body?.clientType || req.body?.platform,
      paymentAttemptAlreadyCounted: isGcash,
    });
    checkoutStarted = true;
    const [hydratedOrder] = await hydrateOrdersWithInventoryQrCodes([order]);
    return res.json({
      order: {
        ...hydratedOrder,
        paymentUrl: checkout.checkoutUrl,
      },
      payment: {
        provider: "paymongo",
        checkoutSessionId: checkout.id,
        checkoutUrl: checkout.checkoutUrl,
        status: checkout.status,
      },
      paymentRetryCount: isGcash ? gcashPaymentAttemptCount(order) : 0,
      paymentRetriesRemaining: isGcash
        ? gcashPaymentAttemptsRemaining(order)
        : null,
    });
  } catch (error) {
    console.error("Failed to retry PayMongo checkout:", error);
    // A provider failure before a session exists is not a completed payment
    // retry. Restore the prior unpaid state and branch inventory so the
    // customer is not charged an attempt or left with blocked stock.
    if (retryClaim && !checkoutStarted) {
      try {
        const claimedOrder = await Order.findById(retryClaim.orderId);
        if (claimedOrder) {
          if (retryClaim.inventoryWasReleased) {
            await releaseOrderInventoryOnce(claimedOrder, "PayMongo retry could not be started.");
          }
          claimedOrder.paymentStatus = retryClaim.previousPaymentStatus;
          claimedOrder.paymongo = {
            ...(claimedOrder.paymongo?.toObject?.() || claimedOrder.paymongo || {}),
            retryAttempts: retryClaim.isGcash
              ? Math.max(0, Number(retryClaim.retryAttempts || 1) - 1)
              : Number(retryClaim.retryAttempts || 0),
            retryInProgress: false,
            retryStartedAt: null,
          };
          await claimedOrder.save();
        }
      } catch (restoreError) {
        console.error("Unable to restore failed PayMongo retry state:", restoreError);
      }
    }
    if (error instanceof HttpError || error instanceof PaymongoError) {
      return res.status(error.status || 500).json({ message: error.message });
    }
    return res.status(500).json({ message: "Unable to start PayMongo checkout." });
  }
};

const verifyPaymongoCheckout = async (req, res) => {
  try {
    let order = await Order.findOne({
      $or: [{ _id: req.params.orderId }, { orderCode: req.params.orderId }],
    });
    if (!order) {
      return res.status(404).json({ message: "Order not found" });
    }
    const currentUserId = String(req.authUser?._id || "");
    const isOwner = String(order.customer || "") === currentUserId;
    if (!isOwner && !["admin", "superadmin"].includes(req.authUser.role)) {
      return res.status(403).json({ message: "Forbidden" });
    }
    if (
      req.authUser.role === "admin" &&
      ![order.customerBranch, order.stockSourceBranch].includes(req.activeBranch)
    ) {
      return res.status(403).json({ message: "This order belongs to another branch." });
    }
    const paymentProvider = String(order.paymentProvider || "").toLowerCase();
    if (paymentProvider === "xendit") {
      const synced = await syncXenditOrderFromProvider(order);
      order = synced.order;
      const [hydratedOrder] = await hydrateOrdersWithInventoryQrCodes([order]);
      return res.json({
        order: hydratedOrder,
        paymentStatus: order.paymentStatus,
        xenditStatus: order.xendit?.status || "",
        matched: true,
      });
    }
    if (paymentProvider !== "paymongo") {
      return res.status(400).json({ message: "This order does not use a supported online checkout." });
    }
    order = await expireAbandonedCheckoutIfDue(order);
    const checkoutSessionId = String(order.paymongo?.checkoutSessionId || "").trim();
    if (!checkoutSessionId) {
      return res.status(400).json({ message: "PayMongo checkout session is not linked to this order." });
    }

    const session = await getCheckoutSession(checkoutSessionId);
    const event = buildEventFromCheckoutSession(session);
    if (checkoutSessionLooksPaid(session) || checkoutSessionLooksClosed(session)) {
      if (checkoutSessionLooksPaid(session)) {
        assertPaymongoAmountMatchesOrder(order, session);
      }
      await applyPaymongoEventToOrder(order, event, session);
    } else if (String(order.paymentStatus || "").toLowerCase() !== "paid") {
      const expiryAt = checkoutExpiryAt(order, session);
      const refreshed = await Order.findOneAndUpdate({
        _id: order._id,
        paymentStatus: order.paymentStatus,
        "paymongo.checkoutSessionId": checkoutSessionId,
        "paymongo.retryInProgress": { $ne: true },
      }, { $set: {
        "paymongo.status": session?.data?.attributes?.status || order.paymongo?.status || "",
        "paymongo.raw": session,
        ...(expiryAt ? { "paymongo.checkoutExpiresAt": expiryAt } : {}),
      } }, { new: true });
      // A checkout may have been replaced while the provider was responding.
      order = refreshed || await Order.findById(order._id);
      if (!order) return res.status(404).json({ message: "Order not found" });
      if (refreshed && expiryAt && !checkoutHasPaymentInFlight(session)) {
        order = await expireAbandonedCheckoutIfDue(order);
      }
    }

    const [hydratedOrder] = await hydrateOrdersWithInventoryQrCodes([order]);
    return res.json({
      order: hydratedOrder,
      paymentStatus: order.paymentStatus,
      paymongoStatus: order.paymongo?.status || "",
      matched: true,
    });
  } catch (error) {
    console.error("Failed to verify PayMongo checkout:", error);
    if (error instanceof PaymongoError || error instanceof XenditError || error instanceof HttpError) {
      return res.status(error.status || 500).json({ message: error.message });
    }
    return res.status(500).json({ message: "Unable to verify PayMongo checkout." });
  }
};

module.exports = {
  createOrder,
  listMyOrders,
  getMyOrderById,
  getMyOrderSummary,
  approveOrder,
  listOrdersForAdmin,
  getOrderByIdForAdmin,
  processOrder,
  recoverOrder,
  updateRefundReview,
  requestCustomerCancellation,
  handlePaymongoWebhook,
  handleXenditWebhook,
  handlePaymongoReturn,
  retryPaymongoCheckout,
  verifyPaymongoCheckout,
};
