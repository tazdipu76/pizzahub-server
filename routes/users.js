import { Router } from "express";
import { ObjectId } from "mongodb";
import { authenticateJWT, requireAdmin } from "../lib/auth.js";
import { getDb } from "../lib/db.js";
import { asyncHandler, escapeRegex, isPremiumActive, normalizeUser, pagination, pageMeta, userFilter } from "../lib/helpers.js";

const router = Router();

export async function vendorInfo(db, vendorId) {
  if (!vendorId) return null;
  const u = await db.collection("user").findOne(userFilter(vendorId));
  if (!u) return null;
  return {
    id: String(u._id),
    name: u.name || "",
    businessName: u.businessName || "",
    image: u.image || "",
    // Computed from current subscription state (incl. legacy Lifetime), so
    // featured ordering never relies on a stale per-item snapshot.
    isPremium: isPremiumActive(u),
  };
}

router.get("/me", authenticateJWT, asyncHandler(async (req, res) => {
  res.json({ user: req.user });
}));

// Whitelisted profile update: role / subscription / blocked can NEVER be changed here.
router.patch("/me", authenticateJWT, asyncHandler(async (req, res) => {
  const allowed = {};
  if (typeof req.body?.name === "string" && req.body.name.trim()) allowed.name = req.body.name.trim().slice(0, 100);
  if (typeof req.body?.image === "string") allowed.image = req.body.image;
  if (req.user.role === "vendor" && typeof req.body?.businessName === "string") {
    allowed.businessName = req.body.businessName.trim().slice(0, 120);
  }
  if (!Object.keys(allowed).length) return res.status(400).json({ error: "No updatable fields provided" });
  allowed.updatedAt = new Date();
  const db = await getDb();
  await db.collection("user").updateOne(userFilter(req.userId), { $set: allowed });
  const fresh = normalizeUser(await db.collection("user").findOne(userFilter(req.userId)));
  res.json({ user: fresh });
}));

// Admin: list/search/filter users + block/unblock (optional assignment feature, implemented).
router.get("/admin/list", authenticateJWT, requireAdmin, asyncHandler(async (req, res) => {
  const db = await getDb();
  const { page, limit, skip } = pagination(req.query);
  const filter = {};
  if (req.query.role) filter.role = req.query.role;
  if (req.query.search) {
    const rx = new RegExp(escapeRegex(req.query.search), "i");
    filter.$or = [{ name: rx }, { email: rx }];
  }
  const total = await db.collection("user").countDocuments(filter);
  const docs = await db.collection("user").find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray();
  res.json({ users: docs.map(normalizeUser), ...pageMeta(total, page, limit) });
}));

router.get("/admin/:id", authenticateJWT, requireAdmin, asyncHandler(async (req, res) => {
  const db = await getDb();
  const doc = await db.collection("user").findOne(userFilter(req.params.id));
  if (!doc) return res.status(404).json({ error: "User not found" });
  res.json({ user: normalizeUser(doc) });
}));

router.patch("/admin/:id/block", authenticateJWT, requireAdmin, asyncHandler(async (req, res) => {
  const isBlocked = Boolean(req.body?.isBlocked);
  if (String(req.params.id) === req.userId && isBlocked) {
    return res.status(400).json({ error: "Admins cannot block themselves" });
  }
  const db = await getDb();
  const r = await db.collection("user").updateOne(
    userFilter(req.params.id),
    { $set: { isBlocked, updatedAt: new Date() } },
  );
  if (!r.matchedCount) return res.status(404).json({ error: "User not found" });
  if (isBlocked) {
    // Invalidate existing Better Auth sessions (both id representations)
    // so a blocked user cannot keep using an already-issued session.
    const targetId = String(req.params.id);
    const userIdValues = ObjectId.isValid(targetId)
      ? [targetId, new ObjectId(targetId)]
      : [targetId];
    await db
      .collection("session")
      .deleteMany({ userId: { $in: userIdValues } })
      .catch(() => {});
  }
  res.json({ message: isBlocked ? "User blocked" : "User unblocked" });
}));

export default router;
