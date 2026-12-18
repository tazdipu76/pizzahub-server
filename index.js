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