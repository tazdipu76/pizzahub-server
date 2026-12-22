import { Router } from "express";
import { authenticateJWT, requireVendor } from "../lib/auth.js";
import { getDb } from "../lib/db.js";
import { CATEGORIES, asyncHandler, isPremiumActive, parseObjectId } from "../lib/helpers.js";
import { imageUpload, uploadToImgBB } from "../lib/imgbb.js";

const router = Router();
router.use(authenticateJWT, requireVendor);

const FREE_PLAN_ACTIVE_LIMIT = 3;

function freeLimitReachedResponse(res) {
  return res.status(403).json({
    error: `Free plan is limited to ${FREE_PLAN_ACTIVE_LIMIT} active menu items. Deactivate an item or upgrade to Lifetime Premium for unlimited items.`,
    code: "FREE_LIMIT_REACHED",
  });
}

router.get("/stats", asyncHandler(async (req, res) => {
  const db = await getDb();
  const menu = db.collection("menuItems");
  const orders = db.collection("orders");
  const [totalItems, activeItems, pendingItems, pendingOrders, acceptedOrders] = await Promise.all([
    menu.countDocuments({ vendorId: req.userId }),
    menu.countDocuments({ vendorId: req.userId, isActive: true }),
    menu.countDocuments({ vendorId: req.userId, status: "pending" }),
    orders.countDocuments({ vendorId: req.userId, status: "pending" }),
    orders.countDocuments({ vendorId: req.userId, status: "accepted" }),
  ]);
  res.json({
    totalItems, activeItems, pendingItems, pendingOrders, acceptedOrders,
    subscriptionPlan: req.user.effectivePlan,
    subscriptionExpiresAt: req.user.subscriptionExpiresAt || null,
    lifetimePremium: Boolean(req.user.lifetimePremium || req.user.premiumPurchasedAt),
    premiumPurchasedAt: req.user.premiumPurchasedAt || null,
    isPremium: isPremiumActive(req.user),
  });
}));

router.post("/menu", imageUpload.single("image"), asyncHandler(async (req, res) => {
  const { itemName, category, description, price, location } = req.body || {};
  const parsedPrice = Number(price);
  if (!String(itemName || "").trim() || !String(description || "").trim() || !String(location || "").trim()
    || Number.isNaN(parsedPrice) || parsedPrice <= 0) {
    return res.status(400).json({ error: "Item name, description, valid price and location are required" });
  }
  if (!CATEGORIES.includes(category)) return res.status(400).json({ error: "Invalid category" });
  if (!req.file) return res.status(400).json({ error: "Menu item image is required" });

  const db = await getDb();

  if (!isPremiumActive(req.user)) {
    const activeCount = await db.collection("menuItems").countDocuments({
      vendorId: req.userId,
      isActive: true,
    });
    if (activeCount >= FREE_PLAN_ACTIVE_LIMIT) {
      return freeLimitReachedResponse(res);
    }
  }

  const imageUrl = await uploadToImgBB(req.file);
  const now = new Date();
  const doc = {
    vendorId: req.userId,
    itemName: String(itemName).trim(),
    category,
    description: String(description).trim(),
    price: parsedPrice,
    location: String(location).trim(),
    images: [imageUrl],
    isActive: true,
    isVendorPremium: isPremiumActive(req.user),
    status: "pending",
    createdAt: now,
    updatedAt: now,
  };
  const result = await db.collection("menuItems").insertOne(doc);
  res.status(201).json({ item: { ...doc, _id: result.insertedId } });
}));

router.get("/menu", asyncHandler(async (req, res) => {
  const db = await getDb();
  const items = await db.collection("menuItems").find({ vendorId: req.userId }).sort({ createdAt: -1 }).toArray();
  res.json({ items });
}));

async function ownItem(req, res) {
  const objectId = parseObjectId(req.params.id);
  if (!objectId) { res.status(400).json({ error: "Invalid ID" }); return null; }
  const db = await getDb();
  const item = await db.collection("menuItems").findOne({ _id: objectId });
  if (!item) { res.status(404).json({ error: "Item not found" }); return null; }
  if (String(item.vendorId) !== req.userId) { res.status(403).json({ error: "Not your menu item" }); return null; }
  return { db, item };
}

router.patch("/menu/:id", asyncHandler(async (req, res) => {
  const found = await ownItem(req, res);
  if (!found) return;
  const { db, item } = found;
  const updates = { updatedAt: new Date() };
  let importantChange = false;

  if (typeof req.body.itemName === "string" && req.body.itemName.trim()) { updates.itemName = req.body.itemName.trim(); importantChange = true; }
  if (typeof req.body.description === "string" && req.body.description.trim()) updates.description = req.body.description.trim();
  if (typeof req.body.location === "string" && req.body.location.trim()) { updates.location = req.body.location.trim(); importantChange = true; }
  if (req.body.category && CATEGORIES.includes(req.body.category)) { updates.category = req.body.category; importantChange = true; }
  if (req.body.price !== undefined && Number(req.body.price) > 0) { updates.price = Number(req.body.price); importantChange = true; }
  if (typeof req.body.isActive === "boolean") {
    // Only enforce the cap when activating a currently inactive item.
    if (req.body.isActive && !item.isActive && !isPremiumActive(req.user)) {
      const activeCount = await db.collection("menuItems").countDocuments({
        vendorId: req.userId,
        isActive: true,
      });
      if (activeCount >= FREE_PLAN_ACTIVE_LIMIT) {
        return freeLimitReachedResponse(res);
      }
    }
    updates.isActive = req.body.isActive;
  }
  // Material edits to a live item must go through admin re-approval.
  if (importantChange && item.status === "approved") updates.status = "pending";

  await db.collection("menuItems").updateOne({ _id: item._id }, { $set: updates });
  res.json({ message: "Menu item updated", item: { ...item, ...updates } });
}));

router.delete("/menu/:id", asyncHandler(async (req, res) => {
  const found = await ownItem(req, res);
  if (!found) return;
  await found.db.collection("menuItems").deleteOne({ _id: found.item._id });
  res.json({ message: "Menu item deleted" });
}));

export default router;