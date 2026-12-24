import { Router } from "express";
import { getDb } from "../lib/db.js";
import { asyncHandler, escapeRegex, pageMeta, pagination, parseObjectId } from "../lib/helpers.js";
import { vendorInfo } from "./users.js";

const router = Router();

async function enrich(db, items) {
  const enriched = [];
  for (const item of items) {
    const v = await vendorInfo(db, item.vendorId);
    enriched.push({ ...item, vendorName: v?.businessName || v?.name || "PizzaHub Kitchen", vendor: v });
  }
  return enriched;
}

// Public browse: approved + active only. Supports search, category, location,
// price/newest sorting and pagination entirely via query parameters.
router.get("/", asyncHandler(async (req, res) => {
  const db = await getDb();
  const { page, limit, skip } = pagination(req.query);
  const query = { status: "approved", isActive: { $ne: false } };
  if (req.query.search) query.itemName = { $regex: escapeRegex(req.query.search), $options: "i" };
  if (req.query.category && req.query.category !== "all") query.category = String(req.query.category);
  if (req.query.location) query.location = { $regex: escapeRegex(req.query.location), $options: "i" };

  // Featured placement is dynamic: premium vendors first (computed from the
  // vendor's current subscription, not the item's stale isVendorPremium
  // snapshot), then newest. Requires enriching before slicing the page.
  if (req.query.featured === "true") {
    const all = await db.collection("menuItems").find(query).sort({ createdAt: -1 }).toArray();
    const enriched = await enrich(db, all);
    enriched.sort((a, b) => {
      const pa = a.vendor?.isPremium ? 1 : 0;
      const pb = b.vendor?.isPremium ? 1 : 0;
      if (pa !== pb) return pb - pa;
      return new Date(b.createdAt || 0) - new Date(a.createdAt || 0);
    });
    const total = enriched.length;
    return res.json({
      items: enriched.slice(skip, skip + limit),
      ...pageMeta(total, page, limit),
    });
  }

  let sort = { createdAt: -1 };
  if (req.query.sort === "price_asc") sort = { price: 1 };
  else if (req.query.sort === "price_desc") sort = { price: -1 };

  const total = await db.collection("menuItems").countDocuments(query);
  const items = await db.collection("menuItems").find(query).sort(sort).skip(skip).limit(limit).toArray();
  res.json({ items: await enrich(db, items), ...pageMeta(total, page, limit) });
}));

router.get("/:id", asyncHandler(async (req, res) => {
  const objectId = parseObjectId(req.params.id);
  if (!objectId) return res.status(400).json({ error: "Invalid menu item ID" });
  const db = await getDb();
  const item = await db.collection("menuItems").findOne({
    _id: objectId,
    status: "approved",
    isActive: { $ne: false },
  });
  if (!item) return res.status(404).json({ error: "Menu item not found" });
  const [enriched] = await enrich(db, [item]);
  res.json({ item: enriched });
}));

export default router;
