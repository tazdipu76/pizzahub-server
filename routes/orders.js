import { Router } from "express";
import { MongoServerError } from "mongodb";
import { authenticateJWT, requireCustomer, requireVendor } from "../lib/auth.js";
import { getDb } from "../lib/db.js";
import { asyncHandler, parseObjectId } from "../lib/helpers.js";

const customerRouter = Router();
const vendorRouter = Router();

// --- Customer: place order, list own orders, cancel pending -----------------
function isValidFutureDate(value) {
  const s = String(value || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const date = new Date(`${s}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime())) return false;
  const today = new Date();
  const todayUtc = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  return date.getTime() >= todayUtc;
}

customerRouter.post("/", authenticateJWT, requireCustomer, asyncHandler(async (req, res) => {
  const { itemId, deliveryDate, deliveryAddress, message = "" } = req.body || {};
  const itemObjectId = parseObjectId(itemId);
  if (!itemObjectId || !deliveryDate || !String(deliveryAddress || "").trim()) {
    return res.status(400).json({ error: "Item, delivery date and address are required" });
  }
  if (!isValidFutureDate(deliveryDate)) {
    return res.status(400).json({ error: "Delivery date must be today or a future date (YYYY-MM-DD)" });
  }
  const db = await getDb();
  // Price/vendor are always read from the trusted menu document, never the body.
  const item = await db.collection("menuItems").findOne({
    _id: itemObjectId, status: "approved", isActive: { $ne: false },
  });
  if (!item) return res.status(404).json({ error: "Menu item is unavailable" });
  if (String(item.vendorId) === req.userId) return res.status(403).json({ error: "You cannot order your own item" });

  const doc = {
    itemId: String(item._id),
    itemName: item.itemName,
    itemImage: item.images?.[0] || "",
    unitPrice: Number(item.price),
    vendorId: String(item.vendorId),
    customerId: req.userId,
    customerName: req.user.name || "",
    customerEmail: req.user.email || "",
    deliveryDate: String(deliveryDate),
    deliveryAddress: String(deliveryAddress).trim(),
    message: String(message || "").trim(),
    status: "pending",
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  try {
    const result = await db.collection("orders").insertOne(doc);
    return res.status(201).json({ order: { ...doc, _id: result.insertedId } });
  } catch (err) {
    // Partial unique index: one active order per customer/item/date.
    if (err instanceof MongoServerError && err.code === 11000) {
      return res.status(409).json({ error: "You already have an active order for this item on that date" });
    }
    throw err;
  }
}));

customerRouter.get("/my", authenticateJWT, requireCustomer, asyncHandler(async (req, res) => {
  const db = await getDb();
  const orders = await db.collection("orders").find({ customerId: req.userId }).sort({ createdAt: -1 }).toArray();
  const counts = { total: orders.length, pending: 0, accepted: 0, rejected: 0, cancelled: 0 };
  for (const o of orders) if (counts[o.status] !== undefined) counts[o.status] += 1;
  res.json({ orders, counts });
}));

customerRouter.patch("/:id/cancel", authenticateJWT, requireCustomer, asyncHandler(async (req, res) => {
  const objectId = parseObjectId(req.params.id);
  if (!objectId) return res.status(400).json({ error: "Invalid ID" });
  const db = await getDb();
  const order = await db.collection("orders").findOne({ _id: objectId });
  if (!order) return res.status(404).json({ error: "Order not found" });
  if (String(order.customerId) !== req.userId) return res.status(403).json({ error: "Not your order" });
  if (order.status !== "pending") return res.status(400).json({ error: "Only pending orders can be cancelled" });
  // Atomic transition: only succeeds if still pending under this customer.
  const updated = await db.collection("orders").updateOne(
    { _id: objectId, customerId: req.userId, status: "pending" },
    { $set: { status: "cancelled", updatedAt: new Date() } },
  );
  if (!updated.modifiedCount) return res.status(400).json({ error: "Only pending orders can be cancelled" });
  res.json({ message: "Order cancelled" });
}));

// --- Vendor: incoming orders + accept/reject once ---------------------------
vendorRouter.get("/orders", authenticateJWT, requireVendor, asyncHandler(async (req, res) => {
  const db = await getDb();
  const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 100));
  const query = { vendorId: req.userId };
  if (req.query.status && ["pending", "accepted", "rejected", "cancelled"].includes(req.query.status)) {
    query.status = req.query.status;
  }
  const orders = await db.collection("orders").find(query).sort({ createdAt: -1 }).limit(limit).toArray();
  res.json({ orders });
}));

vendorRouter.patch("/orders/:id/status", authenticateJWT, requireVendor, asyncHandler(async (req, res) => {
  const objectId = parseObjectId(req.params.id);
  const { status } = req.body || {};
  if (!objectId) return res.status(400).json({ error: "Invalid ID" });
  if (!["accepted", "rejected"].includes(status)) return res.status(400).json({ error: "Invalid status transition" });
  const db = await getDb();
  const order = await db.collection("orders").findOne({ _id: objectId });
  if (!order) return res.status(404).json({ error: "Order not found" });
  if (String(order.vendorId) !== req.userId) return res.status(403).json({ error: "Not your order" });
  if (order.status !== "pending") return res.status(400).json({ error: "Order has already been decided" });
  // Atomic transition: only succeeds if still pending under this vendor, so
  // concurrent accept/reject calls cannot double-decide an order.
  const updated = await db.collection("orders").updateOne(
    { _id: objectId, vendorId: req.userId, status: "pending" },
    { $set: { status, updatedAt: new Date() } },
  );
  if (!updated.modifiedCount) return res.status(400).json({ error: "Order has already been decided" });
  res.json({ message: `Order ${status}` });
}));

export { customerRouter as ordersRouter, vendorRouter };
