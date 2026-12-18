import { Router } from "express";
import { MongoServerError } from "mongodb";
import { authenticateJWT, requireCustomer } from "../lib/auth.js";
import { getDb } from "../lib/db.js";
import { asyncHandler, parseObjectId, userFilter } from "../lib/helpers.js";
import { imageUpload, uploadToImgBB } from "../lib/imgbb.js";

const router = Router();

// Generic authenticated ImgBB upload (profile images, menu images).
router.post("/image", authenticateJWT, imageUpload.single("image"), asyncHandler(async (req, res) => {
  const url = await uploadToImgBB(req.file);
  res.json({ url });
}));

// --- Optional feature: reviews & ratings ------------------------------------
router.get("/reviews/:itemId", asyncHandler(async (req, res) => {
  const db = await getDb();
  const itemId = String(req.params.itemId);
  const reviews = await db.collection("reviews").find({ itemId }).sort({ createdAt: -1 }).toArray();
  const average = reviews.length
    ? Math.round((reviews.reduce((s, r) => s + r.rating, 0) / reviews.length) * 10) / 10
    : null;
  res.json({ reviews, average, count: reviews.length });
}));

router.post("/reviews", authenticateJWT, requireCustomer, asyncHandler(async (req, res) => {
  const itemObjectId = parseObjectId(req.body?.itemId);
  const rating = Number(req.body?.rating);
  if (!itemObjectId || Number.isNaN(rating) || rating < 1 || rating > 5) {
    return res.status(400).json({ error: "Valid item and rating (1-5) are required" });
  }
  const db = await getDb();
  const item = await db.collection("menuItems").findOne({ _id: itemObjectId, status: "approved" });
  if (!item) return res.status(404).json({ error: "Menu item not found" });
  const doc = {
    itemId: String(item._id),
    userId: req.userId,
    userName: req.user.name || "",
    rating: Math.round(rating),
    comment: String(req.body.comment || "").slice(0, 500),
    createdAt: new Date(),
  };
  try {
    const result = await db.collection("reviews").insertOne(doc);
    return res.status(201).json({ review: { ...doc, _id: result.insertedId } });
  } catch (err) {
    if (err instanceof MongoServerError && err.code === 11000) {
      return res.status(409).json({ error: "You have already reviewed this item" });
    }
    throw err;
  }
}));

// --- Optional feature: favorites / wishlist ---------------------------------
router.get("/favorites", authenticateJWT, requireCustomer, asyncHandler(async (req, res) => {
  const db = await getDb();
  const ids = (req.user.favorites || []).map((f) => parseObjectId(f)).filter(Boolean);
  const items = ids.length
    ? await db.collection("menuItems").find({ _id: { $in: ids } }).toArray()
    : [];
  res.json({ items, favorites: req.user.favorites || [] });
}));

router.post("/favorites/:itemId", authenticateJWT, requireCustomer, asyncHandler(async (req, res) => {
  const itemObjectId = parseObjectId(req.params.itemId);
  if (!itemObjectId) return res.status(400).json({ error: "Invalid ID" });
  const db = await getDb();
  const favorites = new Set((req.user.favorites || []).map(String));
  const key = String(itemObjectId);
  const adding = !favorites.has(key);
  if (adding) favorites.add(key); else favorites.delete(key);
  const next = [...favorites];
  await db.collection("user").updateOne(userFilter(req.userId), { $set: { favorites: next, updatedAt: new Date() } });
  res.json({ favorites: next, isFavorite: adding });
}));

export default router;
