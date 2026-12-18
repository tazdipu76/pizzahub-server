import "dotenv/config";
import cors from "cors";
import express from "express";
import { closeDb, ensureIndexes, getDb } from "./lib/db.js";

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
      return cb(new Error("CORS: origin not allowed"));
    },
    credentials: true,
  }),
);

// Stripe webhook needs the raw body for signature verification and will be
// mounted BEFORE express.json() (see routes/subscriptions.js mount below).

app.use(express.json({ limit: "1mb" }));

import usersRouter from "./routes/users.js";

app.use("/api/users", usersRouter);

app.get("/", (req, res) => res.json({ name: "PizzaHub API", status: "ok" }));
app.get("/health", async (req, res) => {
  try {
    await getDb();
    res.json({ status: "ok", db: "connected" });
  } catch {
    res.status(503).json({ status: "error", db: "unavailable" });
  }
});

app.use((req, res) => res.status(404).json({ error: "Route not found" }));
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error(err);
  res.status(err.status || 500).json({ error: "Internal server error" });
});

const server = app.listen(port, async () => {
  try {
    const db = await getDb();
    await ensureIndexes(db);
    console.log(`PizzaHub API listening on port ${port}`);
  } catch (err) {
    console.error("Failed to connect to MongoDB at startup:", err);
    process.exit(1);
  }
});

// Close the MongoClient only on controlled graceful shutdown — never per request.
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, async () => {
    server.close(async () => {
      await closeDb();
      process.exit(0);
    });
  });
}
