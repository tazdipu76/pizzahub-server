import "dotenv/config";
import cors from "cors";
import express from "express";
import rateLimit from "express-rate-limit";
import { closeDb, ensureIndexes, getDb } from "./lib/db.js";
import adminRouter from "./routes/admin.js";
import menuRouter from "./routes/menu.js";
import { ordersRouter, vendorRouter } from "./routes/orders.js";
import { checkoutRouter, stripeWebhook } from "./routes/payments.js";
import uploadsRouter from "./routes/uploads.js";
import usersRouter from "./routes/users.js";
import vendorMenuRouter from "./routes/vendor.js";

const app = express();
const port = process.env.PORT || 8000;

const allowedOrigins = [
  process.env.FRONTEND_URL,
  process.env.CLIENT_URL,
  "http://localhost:3000",
].filter(Boolean);

app.use(
  cors({
    origin(origin, cb) {
      if (!origin || allowedOrigins.includes(origin)) return cb(null, true);
      return cb(new Error("Origin not allowed by CORS"));
    },
    credentials: true,
    allowedHeaders: ["Content-Type", "Authorization"],
  }),
);

// Stripe webhook MUST see the raw body and be registered before express.json().
app.post("/webhooks/stripe", express.raw({ type: "application/json" }), stripeWebhook);
app.post("/api/webhooks/stripe", express.raw({ type: "application/json" }), stripeWebhook);

app.use(express.json({ limit: "1mb" }));
app.use(
  "/api",
  rateLimit({ windowMs: 15 * 60 * 1000, max: 300, standardHeaders: true, legacyHeaders: false }),
);

app.get("/", (_req, res) => {
  res.json({ status: "ok", service: "PizzaHub API", health: "/health" });
});

app.get("/health", async (_req, res) => {
  try {
    const db = await getDb();
    await db.command({ ping: 1 });
    res.json({ status: "ok" });
  } catch {
    res.status(500).json({ status: "error" });
  }
});

app.use("/api/menu", menuRouter);
app.use("/api/users", usersRouter);
app.use("/api/profile", usersRouter); // alias: PATCH /api/profile mirrors /api/users/me
app.use("/api/vendor", vendorMenuRouter);
app.use("/api/vendor", vendorRouter);
app.use("/api/orders", ordersRouter);
app.use("/api/customer/orders", ordersRouter);
app.use("/api/admin", adminRouter);
app.use("/api/vendor/subscription", checkoutRouter);
app.use("/api/payments", checkoutRouter);
app.use("/api/uploads", uploadsRouter);
app.use("/api", uploadsRouter);

app.use((req, res) => res.status(404).json({ error: "Route not found" }));

// Central error handler: never leak stack traces or secrets to clients.
app.use((err, _req, res, _next) => {
  const status = err.status || (err.name === "MulterError" ? 400 : 500);
  if (status >= 500) console.error(err.message);
  res.status(status).json({ error: status >= 500 ? "Internal server error" : err.message });
});

const server = app.listen(port, async () => {
  console.log(`PizzaHub Express server running on port ${port}`);
  try {
    const db = await getDb();
    await ensureIndexes(db);
    console.log("MongoDB connected; indexes ensured");
  } catch (err) {
    console.error("MongoDB startup connection failed:", err.message);
  }
});

async function shutdown(signal) {
  console.log(`Received ${signal}, closing server and MongoDB connection...`);
  server.close(async () => {
    await closeDb();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10000).unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

// Vercel-কে সার্ভার রিকোয়েস্ট হ্যান্ডেল করার জন্য app এক্সপোর্ট করা আবশ্যক
export default app;
