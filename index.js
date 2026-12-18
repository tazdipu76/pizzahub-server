import "dotenv/config";
import cors from "cors";
import express from "express";
import rateLimit from "express-rate-limit";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { MongoClient, ObjectId } from "mongodb";
import multer from "multer";
import Stripe from "stripe";

const app = express();
const port = process.env.PORT || 5000;

const CATEGORIES = [
  "Classic Pizzas",
  "Vegetarian Pizzas",
  "Meat Lovers",
  "Specialty / Gourmet Pizzas",
  "Sides & Appetizers",
  "Beverages & Desserts",
];

const ALLOWED_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
]);
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

// ============================================================================
// 1. MongoDB Singleton Connection (No per-request close, no stale promise)
// ============================================================================
let mongoClientPromise = null;
let mongoClientInstance = null;

async function getDb() {
  const uri = process.env.MONGODB_URI;
  const dbName = process.env.MONGODB_DATABASE;

  if (!uri) {
    throw new Error("MONGODB_URI is not configured");
  }

  if (!mongoClientPromise) {
    const client = new MongoClient(uri, {
      maxPoolSize: 20,
      minPoolSize: 2,
      serverSelectionTimeoutMS: 10000,
    });

    mongoClientPromise = client
      .connect()
      .then((connected) => {
        mongoClientInstance = connected;
        return connected;
      })
      .catch((err) => {
        mongoClientPromise = null;
        mongoClientInstance = null;
        throw err;
      });
  }

  const client = await mongoClientPromise;
  return dbName ? client.db(dbName) : client.db();
}

async function closeDb() {
  if (mongoClientInstance) {
    await mongoClientInstance.close();
    mongoClientInstance = null;
    mongoClientPromise = null;
  }
}

// ============================================================================
// 2. JWKS / JWT Verification (jose only — NO Better Auth in Express)
// ============================================================================
let jwksResolver = null;

function getJwks() {
  if (!jwksResolver) {
    const jwksUrl = process.env.AUTH_JWKS_URL;
    if (!jwksUrl) {
      throw new Error("AUTH_JWKS_URL is not configured");
    }
    jwksResolver = createRemoteJWKSet(new URL(jwksUrl));
  }
  return jwksResolver;
}

async function authenticateJWT(req, res, next) {
  try {
    const authHeader = req.headers.authorization || "";
    const [scheme, token] = authHeader.split(" ");

    if (scheme !== "Bearer" || !token) {
      return res.status(401).json({ message: "Missing or invalid authorization token" });
    }

    const verifyOptions = {
      algorithms: [process.env.AUTH_JWT_ALGORITHM || "EdDSA"],
    };
    if (process.env.AUTH_ISSUER) verifyOptions.issuer = process.env.AUTH_ISSUER;
    if (process.env.AUTH_AUDIENCE) verifyOptions.audience = process.env.AUTH_AUDIENCE;

    const { payload } = await jwtVerify(token, getJwks(), verifyOptions);
    const sub = payload.sub;
    if (!sub) {
      return res.status(401).json({ message: "Token missing subject" });
    }

    const db = await getDb();
    const users = db.collection("users");

    let user = await users.findOne({ id: sub });
    if (!user && ObjectId.isValid(sub)) {
      user = await users.findOne({ _id: new ObjectId(sub) });
    }
    if (!user && payload.email) {
      user = await users.findOne({ email: payload.email });
    }

    if (!user) {
      return res.status(401).json({ message: "User not found" });
    }
    if (user.isBlocked) {
      return res.status(403).json({ message: "Account is blocked" });
    }

    const now = new Date();
    const isSubscriptionActive =
      user.subscriptionPlan === "premium" &&
      (!user.subscriptionExpiresAt || new Date(user.subscriptionExpiresAt) > now);

    req.auth = {
      payload,
      user: {
        ...user,
        _idStr: String(user._id),
        authUserId: user.id || String(user._id),
        role: user.role || "customer",
        effectivePlan: isSubscriptionActive ? "premium" : "free",
      },
    };

    return next();
  } catch {
    return res.status(401).json({ message: "Invalid or expired JWT" });
  }
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.auth?.user) {
      return res.status(401).json({ message: "Authentication required" });
    }
    if (!roles.includes(req.auth.user.role)) {
      return res.status(403).json({ message: "Insufficient permissions" });
    }
    return next();
  };
}

const requireCustomer = requireRole("customer");
const requireVendor = requireRole("vendor");
const requireAdmin = requireRole("admin");

// ============================================================================
// 3. ImgBB Upload Helper
// ============================================================================
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMAGE_BYTES },
});

async function uploadToImgBB(file) {
  if (!file || !file.buffer) {
    throw new Error("Image file is required");
  }
  if (!ALLOWED_MIME_TYPES.has(file.mimetype)) {
    throw new Error("Unsupported image format");
  }
  if (file.size > MAX_IMAGE_BYTES) {
    throw new Error("Image exceeds 5MB limit");
  }

  const apiKey = process.env.IMGBB_API_KEY;
  if (!apiKey) {
    throw new Error("IMGBB_API_KEY is not configured");
  }

  const formData = new FormData();
  formData.append("image", file.buffer.toString("base64"));

  const response = await fetch(`https://api.imgbb.com/1/upload?key=${apiKey}`, {
    method: "POST",
    body: formData,
  });

  const data = await response.json();
  if (!response.ok || !data?.success || !data?.data?.url) {
    throw new Error("Failed to upload image to ImgBB");
  }

  return data.data.url;
}

// ============================================================================
// 4. CORS & Stripe Webhook (MUST be before express.json())
// ============================================================================
const allowedOrigin = process.env.FRONTEND_URL || process.env.CLIENT_URL || "http://localhost:3000";

app.use(
  cors({
    origin: allowedOrigin,
    credentials: true,
    allowedHeaders: ["Content-Type", "Authorization"],
  })
);

app.post(
  "/webhooks/stripe",
  express.raw({ type: "application/json" }),
  async (req, res) => {
    const secretKey = process.env.STRIPE_SECRET_KEY;
    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

    if (!secretKey || !webhookSecret) {
      return res.status(500).json({ message: "Stripe webhook not configured" });
    }

    const stripe = new Stripe(secretKey);
    const sig = req.headers["stripe-signature"];

    let event;
    try {
      event = stripe.webhooks.constructEvent(req.body, sig, webhookSecret);
    } catch {
      return res.status(400).json({ message: "Invalid webhook signature" });
    }

    const db = await getDb();
    const users = db.collection("users");
    const transactions = db.collection("transactions");

    try {
      if (event.type === "checkout.session.completed") {
        const session = event.data.object;
        const vendorId = session.metadata?.vendorId;
        const existingTx = await transactions.findOne({ stripeEventId: event.id });

        if (!existingTx && vendorId) {
          const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
          const filter = ObjectId.isValid(vendorId)
            ? { $or: [{ _id: new ObjectId(vendorId) }, { id: vendorId }] }
            : { id: vendorId };

          await users.updateOne(filter, {
            $set: {
              subscriptionPlan: "premium",
              subscriptionExpiresAt: expiresAt,
              stripeCustomerId: session.customer || null,
              stripeSubscriptionId: session.subscription || null,
              updatedAt: new Date(),
            },
          });

          await transactions.insertOne({
            stripeEventId: event.id,
            sessionId: session.id,
            vendorId,
            plan: "premium",
            amount: (session.amount_total || 0) / 100,
            currency: session.currency || "usd",
            status: "succeeded",
            createdAt: new Date(),
          });
        }
      }

      if (
        event.type === "customer.subscription.deleted" ||
        event.type === "invoice.payment_failed"
      ) {
        const obj = event.data.object;
        if (obj.customer) {
          await users.updateMany(
            { stripeCustomerId: obj.customer },
            {
              $set: {
                subscriptionPlan: "free",
                subscriptionExpiresAt: new Date(),
                updatedAt: new Date(),
              },
            }
          );
        }
      }

      return res.json({ received: true });
    } catch {
      return res.status(500).json({ message: "Webhook processing failed" });
    }
  }
);

app.use(express.json({ limit: "1mb" }));
app.use(
  "/api",
  rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 300,
    standardHeaders: true,
    legacyHeaders: false,
  })
);



// ============================================================================
// 5. Health & Public Routes
// ============================================================================
app.get("/health", async (req, res) => {
  try {
    const db = await getDb();
    await db.command({ ping: 1 });
    return res.json({ status: "ok" });
  } catch {
    return res.status(500).json({ status: "error" });
  }
});

app.get("/api/menu", async (req, res) => {
  try {
    const db = await getDb();
    const menuItems = db.collection("menuItems");
    const users = db.collection("users");

    const {
      search = "",
      category = "",
      location = "",
      sort = "newest",
      page = "1",
      limit = "12",
      featured = "",
    } = req.query;

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(50, Math.max(1, parseInt(limit, 10) || 12));

    const query = { status: "approved", isActive: { $ne: false } };
    if (String(search).trim()) {
      query.itemName = { $regex: String(search).trim(), $options: "i" };
    }
    if (category && category !== "all") {
      query.category = category;
    }
    if (String(location).trim()) {
      query.location = { $regex: String(location).trim(), $options: "i" };
    }

    let sortSpec = { createdAt: -1 };
    if (sort === "price_asc") sortSpec = { price: 1 };
    if (sort === "price_desc") sortSpec = { price: -1 };
    if (featured === "true") sortSpec = { isVendorPremium: -1, createdAt: -1 };

    const total = await menuItems.countDocuments(query);
    const items = await menuItems
      .find(query)
      .sort(sortSpec)
      .skip((pageNum - 1) * limitNum)
      .limit(limitNum)
      .toArray();

    const vendorIds = [...new Set(items.map((i) => i.vendorId).filter(Boolean))];
    const vendorDocs = vendorIds.length
      ? await users
          .find({
            $or: [
              { id: { $in: vendorIds } },
              {
                _id: {
                  $in: vendorIds
                    .filter((id) => ObjectId.isValid(id))
                    .map((id) => new ObjectId(id)),
                },
              },
            ],
          })
          .project({ name: 1, businessName: 1, subscriptionPlan: 1, image: 1 })
          .toArray()
      : [];

    const vendorMap = new Map();
    for (const v of vendorDocs) {
      vendorMap.set(String(v._id), v);
      if (v.id) vendorMap.set(v.id, v);
    }

    const enriched = items.map((item) => {
      const v = vendorMap.get(item.vendorId);
      return {
        ...item,
        vendorName: v?.businessName || v?.name || "PizzaHub Kitchen",
        vendorPlan: v?.subscriptionPlan || "free",
      };
    });

    return res.json({
      items: enriched,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        totalPages: Math.ceil(total / limitNum),
      },
    });
  } catch {
    return res.status(500).json({ message: "Failed to load menu items" });
  }
});

app.get("/api/menu/:id", async (req, res) => {
  try {
    const { id } = req.params;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ message: "Invalid menu item ID" });
    }

    const db = await getDb();
    const item = await db.collection("menuItems").findOne({
      _id: new ObjectId(id),
      status: "approved",
      isActive: { $ne: false },
    });

    if (!item) {
      return res.status(404).json({ message: "Menu item not found" });
    }

    return res.json({ item });
  } catch {
    return res.status(500).json({ message: "Failed to fetch menu item" });
  }
});

// ============================================================================
// 6. Profile & Upload Routes
// ============================================================================
app.patch("/api/profile", authenticateJWT, async (req, res) => {
  try {
    const { name, image, businessName } = req.body || {};
    const updates = { updatedAt: new Date() };

    if (typeof name === "string" && name.trim().length >= 2) {
      updates.name = name.trim();
    }
    if (typeof image === "string") {
      updates.image = image.trim();
    }
    if (req.auth.user.role === "vendor" && typeof businessName === "string") {
      updates.businessName = businessName.trim();
    }

    const db = await getDb();
    await db.collection("users").updateOne({ _id: req.auth.user._id }, { $set: updates });

    return res.json({ message: "Profile updated", updates });
  } catch {
    return res.status(500).json({ message: "Failed to update profile" });
  }
});

app.post("/api/uploads/image", authenticateJWT, upload.single("image"), async (req, res) => {
  try {
    const url = await uploadToImgBB(req.file);
    return res.json({ url });
  } catch (err) {
    return res.status(400).json({ message: err.message || "Upload failed" });
  }
});

// ============================================================================
// 7. Vendor Routes
// ============================================================================
app.post(
  "/api/vendor/menu",
  authenticateJWT,
  requireVendor,
  upload.single("image"),
  async (req, res) => {
    try {
      const { itemName, category, description, price, location } = req.body || {};
      const parsedPrice = Number(price);

      if (
        !itemName ||
        !category ||
        !description ||
        !location ||
        Number.isNaN(parsedPrice) ||
        parsedPrice <= 0
      ) {
        return res.status(400).json({ message: "All required fields must be valid" });
      }
      if (!CATEGORIES.includes(category)) {
        return res.status(400).json({ message: "Invalid category" });
      }
      if (!req.file) {
        return res.status(400).json({ message: "Menu item image is required" });
      }

      const db = await getDb();
      const menuItems = db.collection("menuItems");
      const vendorId = req.auth.user.authUserId;

      if (req.auth.user.effectivePlan !== "premium") {
        const activeCount = await menuItems.countDocuments({
          vendorId,
          isActive: { $ne: false },
          status: { $ne: "rejected" },
        });
        if (activeCount >= 3) {
          return res.status(403).json({
            message:
              "Free plan allows up to 3 active menu items. Upgrade to Premium for unlimited items.",
          });
        }
      }

      const imageUrl = await uploadToImgBB(req.file);
      const now = new Date();

      const doc = {
        vendorId,
        itemName: String(itemName).trim(),
        category,
        description: String(description).trim(),
        price: parsedPrice,
        location: String(location).trim(),
        images: [imageUrl],
        isActive: true,
        isVendorPremium: req.auth.user.effectivePlan === "premium",
        status: "pending",
        createdAt: now,
        updatedAt: now,
      };

      const result = await menuItems.insertOne(doc);
      return res.status(201).json({ item: { ...doc, _id: result.insertedId } });
    } catch (err) {
      return res.status(400).json({ message: err.message || "Failed to create menu item" });
    }
  }
);

app.get("/api/vendor/menu", authenticateJWT, requireVendor, async (req, res) => {
  const db = await getDb();
  const items = await db
    .collection("menuItems")
    .find({ vendorId: req.auth.user.authUserId })
    .sort({ createdAt: -1 })
    .toArray();
  return res.json({ items });
});

app.patch("/api/vendor/menu/:id", authenticateJWT, requireVendor, async (req, res) => {
  const { id } = req.params;
  if (!ObjectId.isValid(id)) return res.status(400).json({ message: "Invalid ID" });

  const db = await getDb();
  const menuItems = db.collection("menuItems");
  const item = await menuItems.findOne({ _id: new ObjectId(id) });

  if (!item) return res.status(404).json({ message: "Item not found" });
  if (item.vendorId !== req.auth.user.authUserId) {
    return res.status(403).json({ message: "Not your menu item" });
  }

  const updates = { updatedAt: new Date() };
  if (typeof req.body.isActive === "boolean") {
    if (req.body.isActive && req.auth.user.effectivePlan !== "premium") {
      const activeCount = await menuItems.countDocuments({
        vendorId: req.auth.user.authUserId,
        isActive: true,
        _id: { $ne: item._id },
      });
      if (activeCount >= 3) {
        return res.status(403).json({ message: "Free plan limit of 3 active items reached" });
      }
    }
    updates.isActive = req.body.isActive;
  }

  if (req.body.itemName) updates.itemName = String(req.body.itemName).trim();
  if (req.body.description) updates.description = String(req.body.description).trim();
  if (req.body.location) updates.location = String(req.body.location).trim();
  if (req.body.price !== undefined && Number(req.body.price) > 0) {
    updates.price = Number(req.body.price);
    if (item.status === "approved") updates.status = "pending";
  }

  await menuItems.updateOne({ _id: item._id }, { $set: updates });
  return res.json({ message: "Menu item updated" });
});

app.delete("/api/vendor/menu/:id", authenticateJWT, requireVendor, async (req, res) => {
  const { id } = req.params;
  if (!ObjectId.isValid(id)) return res.status(400).json({ message: "Invalid ID" });

  const db = await getDb();
  const menuItems = db.collection("menuItems");
  const item = await menuItems.findOne({ _id: new ObjectId(id) });

  if (!item) return res.status(404).json({ message: "Item not found" });
  if (item.vendorId !== req.auth.user.authUserId) {
    return res.status(403).json({ message: "Not your menu item" });
  }

  await menuItems.deleteOne({ _id: item._id });
  return res.json({ message: "Menu item deleted" });
});

app.post(
  "/api/vendor/subscription/checkout",
  authenticateJWT,
  requireVendor,
  async (req, res) => {
    try {
      const secretKey = process.env.STRIPE_SECRET_KEY;
      const priceId = process.env.STRIPE_PRICE_ID || "price_1Uo1giKAYpLLu7v5C56JfbRr";
      const frontendUrl =
        process.env.FRONTEND_URL || process.env.CLIENT_URL || "http://localhost:3000";

      if (!secretKey) {
        return res.status(500).json({ message: "Stripe is not configured" });
      }
      if (req.auth.user.effectivePlan === "premium") {
        return res.status(400).json({ message: "Already on an active Premium plan" });
      }

      const stripe = new Stripe(secretKey);
      const session = await stripe.checkout.sessions.create({
        mode: "subscription",
        payment_method_types: ["card"],
        customer_email: req.auth.user.email,
        line_items: [{ price: priceId, quantity: 1 }],
        metadata: {
          vendorId: req.auth.user.authUserId,
          email: req.auth.user.email,
        },
        success_url: `${frontendUrl}/dashboard/vendor?subscription=success`,
        cancel_url: `${frontendUrl}/dashboard/vendor?subscription=cancelled`,
      });

      return res.json({ url: session.url, sessionId: session.id });
    } catch {
      return res.status(500).json({ message: "Failed to create Checkout Session" });
    }
  }
);

app.get("/api/vendor/orders", authenticateJWT, requireVendor, async (req, res) => {
  const db = await getDb();
  const orders = await db
    .collection("orders")
    .find({ vendorId: req.auth.user.authUserId })
    .sort({ createdAt: -1 })
    .toArray();
  return res.json({ orders });
});

app.patch("/api/vendor/orders/:id/status", authenticateJWT, requireVendor, async (req, res) => {
  const { id } = req.params;
  const { status } = req.body || {};
  if (!ObjectId.isValid(id)) return res.status(400).json({ message: "Invalid ID" });
  if (!["accepted", "rejected"].includes(status)) {
    return res.status(400).json({ message: "Invalid status transition" });
  }

  const db = await getDb();
  const order = await db.collection("orders").findOne({ _id: new ObjectId(id) });
  if (!order) return res.status(404).json({ message: "Order not found" });
  if (order.vendorId !== req.auth.user.authUserId) {
    return res.status(403).json({ message: "Not your order" });
  }
  if (order.status !== "pending") {
    return res.status(400).json({ message: "Order status can only be decided once while pending" });
  }

  await db
    .collection("orders")
    .updateOne({ _id: order._id }, { $set: { status, updatedAt: new Date() } });
  return res.json({ message: `Order ${status}` });
});

// ============================================================================
// 8. Customer Order Routes (No Stripe checkout)
// ============================================================================
app.post("/api/orders", authenticateJWT, requireCustomer, async (req, res) => {
  try {
    const { itemId, deliveryDate, deliveryAddress, message = "" } = req.body || {};
    if (!ObjectId.isValid(itemId) || !deliveryDate || !deliveryAddress) {
      return res.status(400).json({ message: "Item, delivery date, and address are required" });
    }

    const db = await getDb();
    const item = await db.collection("menuItems").findOne({
      _id: new ObjectId(itemId),
      status: "approved",
      isActive: { $ne: false },
    });

    if (!item) {
      return res.status(404).json({ message: "Menu item is unavailable" });
    }

    const customerId = req.auth.user.authUserId;
    if (item.vendorId === customerId) {
      return res.status(403).json({ message: "Cannot order your own item" });
    }

    const duplicate = await db.collection("orders").findOne({
      itemId: String(item._id),
      customerId,
      deliveryDate: String(deliveryDate),
      status: { $in: ["pending", "accepted"] },
    });
    if (duplicate) {
      return res.status(409).json({ message: "Duplicate active order for this item and date" });
    }

    const orderDoc = {
      itemId: String(item._id),
      itemName: item.itemName,
      itemImage: item.images?.[0] || "",
      unitPrice: Number(item.price),
      vendorId: item.vendorId,
      customerId,
      customerName: req.auth.user.name,
      customerEmail: req.auth.user.email,
      deliveryDate: String(deliveryDate),
      deliveryAddress: String(deliveryAddress).trim(),
      message: String(message || "").trim(),
      status: "pending",
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const result = await db.collection("orders").insertOne(orderDoc);
    return res.status(201).json({ order: { ...orderDoc, _id: result.insertedId } });
  } catch {
    return res.status(500).json({ message: "Failed to place order" });
  }
});

app.get("/api/orders/my", authenticateJWT, requireCustomer, async (req, res) => {
  const db = await getDb();
  const orders = await db
    .collection("orders")
    .find({ customerId: req.auth.user.authUserId })
    .sort({ createdAt: -1 })
    .toArray();
  return res.json({ orders });
});

app.patch("/api/orders/:id/cancel", authenticateJWT, requireCustomer, async (req, res) => {
  const { id } = req.params;
  if (!ObjectId.isValid(id)) return res.status(400).json({ message: "Invalid ID" });

  const db = await getDb();
  const order = await db.collection("orders").findOne({ _id: new ObjectId(id) });
  if (!order) return res.status(404).json({ message: "Order not found" });
  if (order.customerId !== req.auth.user.authUserId) {
    return res.status(403).json({ message: "Not your order" });
  }
  if (order.status !== "pending") {
    return res.status(400).json({ message: "Only pending orders can be cancelled" });
  }

  await db
    .collection("orders")
    .updateOne({ _id: order._id }, { $set: { status: "cancelled", updatedAt: new Date() } });
  return res.json({ message: "Order cancelled" });
});

// ============================================================================
// 9. Admin Routes
// ============================================================================
app.get("/api/admin/overview", authenticateJWT, requireAdmin, async (req, res) => {
  const db = await getDb();
  const [
    totalUsers,
    totalVendors,
    totalCustomers,
    totalMenuItems,
    pendingMenuItems,
    totalTransactions,
  ] = await Promise.all([
    db.collection("users").countDocuments(),
    db.collection("users").countDocuments({ role: "vendor" }),
    db.collection("users").countDocuments({ role: "customer" }),
    db.collection("menuItems").countDocuments(),
    db.collection("menuItems").countDocuments({ status: "pending" }),
    db.collection("transactions").countDocuments(),
  ]);

  return res.json({
    totalUsers,
    totalVendors,
    totalCustomers,
    totalMenuItems,
    pendingMenuItems,
    totalTransactions,
  });
});

app.get("/api/admin/users", authenticateJWT, requireAdmin, async (req, res) => {
  const { search = "", role = "" } = req.query;
  const query = {};
  if (role && role !== "all") query.role = role;
  if (String(search).trim()) {
    const regex = { $regex: String(search).trim(), $options: "i" };
    query.$or = [{ name: regex }, { email: regex }];
  }

  const db = await getDb();
  const users = await db
    .collection("users")
    .find(query)
    .project({ password: 0 })
    .sort({ createdAt: -1 })
    .toArray();
  return res.json({ users });
});

app.get("/api/admin/menu", authenticateJWT, requireAdmin, async (req, res) => {
  const { status = "", search = "" } = req.query;
  const query = {};
  if (status && status !== "all") query.status = status;
  if (String(search).trim()) {
    query.itemName = { $regex: String(search).trim(), $options: "i" };
  }

  const db = await getDb();
  const items = await db
    .collection("menuItems")
    .find(query)
    .sort({ createdAt: -1 })
    .toArray();
  return res.json({ items });
});

app.patch("/api/admin/menu/:id/status", authenticateJWT, requireAdmin, async (req, res) => {
  const { id } = req.params;
  const { status, isActive } = req.body || {};
  if (!ObjectId.isValid(id)) return res.status(400).json({ message: "Invalid ID" });

  const updates = { updatedAt: new Date() };
  if (status && ["pending", "approved", "rejected"].includes(status)) {
    updates.status = status;
  }
  if (typeof isActive === "boolean") {
    updates.isActive = isActive;
  }

  const db = await getDb();
  await db.collection("menuItems").updateOne({ _id: new ObjectId(id) }, { $set: updates });
  return res.json({ message: "Menu item status updated" });
});

app.delete("/api/admin/menu/:id", authenticateJWT, requireAdmin, async (req, res) => {
  const { id } = req.params;
  if (!ObjectId.isValid(id)) return res.status(400).json({ message: "Invalid ID" });

  const db = await getDb();
  await db.collection("menuItems").deleteOne({ _id: new ObjectId(id) });
  return res.json({ message: "Menu item deleted" });
});

app.get("/api/admin/transactions", authenticateJWT, requireAdmin, async (req, res) => {
  const db = await getDb();
  const transactions = await db
    .collection("transactions")
    .find({})
    .sort({ createdAt: -1 })
    .toArray();
  return res.json({ transactions });
});

// ============================================================================
// 10. Server Startup & Graceful Shutdown
// ============================================================================
const server = app.listen(port, () => {
  console.log(`PizzaHub Express server running on port ${port}`);
});

async function shutdown(signal) {
  console.log(`Received ${signal}, closing MongoDB connection...`);
  server.close(async () => {
    await closeDb();
    process.exit(0);
  });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));