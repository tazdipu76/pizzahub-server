import { Router } from "express";
import { authenticateJWT, requireAdmin } from "../lib/auth.js";
import { getDb } from "../lib/db.js";
import { asyncHandler, escapeRegex, parseObjectId, userFilter } from "../lib/helpers.js";
import { vendorInfo } from "./users.js";

const router = Router();
router.use(authenticateJWT, requireAdmin);

router.get("/overview", asyncHandler(async (req, res) => {
  const db = await getDb();
  const [totalUsers, totalVendors, totalCustomers, totalAdmins, totalPremiumVendors, totalMenuItems, pendingMenuItems, totalOrders, pendingOrders, completedOrders, totalTransactions] = await Promise.all([
    db.collection("user").countDocuments(),
    db.collection("user").countDocuments({ role: "vendor" }),
    db.collection("user").countDocuments({ role: "customer" }),
    db.collection("user").countDocuments({ role: "admin" }),
    db.collection("user").countDocuments({ role: "vendor", subscriptionPlan: "premium" }),
    db.collection("menuItems").countDocuments(),
    db.collection("menuItems").countDocuments({ status: "pending" }),
    db.collection("orders").countDocuments(),
    db.collection("orders").countDocuments({ status: "pending" }),
    db.collection("orders").countDocuments({ status: "accepted" }),
    db.collection("transactions").countDocuments(),
  ]);
  res.json({ totalUsers, totalVendors, totalCustomers, totalAdmins, totalPremiumVendors, totalMenuItems, pendingMenuItems, totalOrders, pendingOrders, completedOrders, totalTransactions });
}));

router.get("/menu", asyncHandler(async (req, res) => {
  const db = await getDb();
  const query = {};
  if (req.query.status && req.query.status !== "all") query.status = String(req.query.status);
  if (req.query.search) query.itemName = { $regex: escapeRegex(req.query.search), $options: "i" };
  const items = await db.collection("menuItems").find(query).sort({ createdAt: -1 }).toArray();
  const enriched = [];
  for (const item of items) {
    const vendor = await vendorInfo(db, item.vendorId);
    // Admin-only enrichment: include email for the approvals table. (The
    // shared vendorInfo intentionally omits email from public menu APIs.)
    let email;
    if (vendor) {
      const owner = await db.collection("user").findOne(userFilter(item.vendorId));
      email = owner?.email;
    }
    enriched.push({ ...item, vendor: vendor ? { ...vendor, email } : null });
  }
  res.json({ items: enriched });
}));

router.patch("/menu/:id/status", asyncHandler(async (req, res) => {
  const objectId = parseObjectId(req.params.id);
  if (!objectId) return res.status(400).json({ error: "Invalid ID" });
  const updates = { updatedAt: new Date() };
  if (req.body?.status && ["pending", "approved", "rejected"].includes(req.body.status)) updates.status = req.body.status;
  if (typeof req.body?.isActive === "boolean") updates.isActive = req.body.isActive;
  if (Object.keys(updates).length === 1) return res.status(400).json({ error: "Nothing to update" });
  const db = await getDb();
  const r = await db.collection("menuItems").updateOne({ _id: objectId }, { $set: updates });
  if (!r.matchedCount) return res.status(404).json({ error: "Menu item not found" });
  res.json({ message: "Menu item updated" });
}));

router.delete("/menu/:id", asyncHandler(async (req, res) => {
  const objectId = parseObjectId(req.params.id);
  if (!objectId) return res.status(400).json({ error: "Invalid ID" });
  const db = await getDb();
  const r = await db.collection("menuItems").deleteOne({ _id: objectId });
  if (!r.deletedCount) return res.status(404).json({ error: "Menu item not found" });
  res.json({ message: "Menu item deleted" });
}));

router.get("/orders", asyncHandler(async (req, res) => {
  const db = await getDb();
  const orders = await db.collection("orders").find({}).sort({ createdAt: -1 }).limit(200).toArray();
  res.json({ orders });
}));

// Read-only: admins can inspect payments but never edit them into "succeeded".
router.get("/transactions", asyncHandler(async (req, res) => {
  const db = await getDb();
  const transactions = await db.collection("transactions").find({}).sort({ createdAt: -1 }).toArray();
  const enriched = [];
  for (const tx of transactions) enriched.push({ ...tx, vendor: await vendorInfo(db, tx.vendorId) });
  res.json({ transactions: enriched });
}));

export default router;
