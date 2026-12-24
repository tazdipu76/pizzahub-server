import { MongoClient } from "mongodb";

// Single MongoClient for the whole Express process.
// Root-cause notes for the historical MongoTopologyClosedError:
//  - The previous code connected lazily inside a per-request middleware with a
//    plain boolean guard, so concurrent first requests raced `client.connect()`.
//  - No code path called client.close() per request (verified by grep), so the
//    fix here is structural: one client, one cached connect promise, cleared
//    ONLY on failure (so a rejected promise is never cached forever), and the
//    client is closed only during graceful shutdown in index.js.
const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
if (!uri) throw new Error("MONGODB_URI is not defined");

// Actual Atlas database holding the preserved Better Auth records
// (collections: user, session, account, jwks). Do not point this at a new DB.
const DB_NAME =
  process.env.MONGODB_DATABASE || process.env.DB_NAME || "wedding-planner";

const client = new MongoClient(uri, {
  maxPoolSize: 20,
  minPoolSize: 1,
  serverSelectionTimeoutMS: 10000,
});
let db = null;
let connectPromise = null;

export function getDb() {
  if (!connectPromise) {
    connectPromise = client
      .connect()
      .then(() => {
        db = client.db(DB_NAME);
        return db;
      })
      .catch((err) => {
        connectPromise = null; // never cache a permanently rejected promise
        throw err;
      });
  }
  return connectPromise;
}

export async function closeDb() {
  connectPromise = null;
  db = null;
  await client.close().catch(() => {});
}

export async function ensureIndexes(database) {
  await Promise.all([
    database.collection("menuItems").createIndexes([
      { key: { status: 1, isActive: 1, createdAt: -1 } },
      { key: { vendorId: 1, createdAt: -1 } },
      { key: { category: 1 } },
      { key: { location: 1 } },
      { key: { price: 1 } },
      { key: { itemName: "text", description: "text" } },
    ]),
    database.collection("orders").createIndexes([
      { key: { customerId: 1, createdAt: -1 } },
      { key: { vendorId: 1, createdAt: -1 } },
      { key: { status: 1 } },
      {
        key: { customerId: 1, itemId: 1, deliveryDate: 1 },
        unique: true,
        partialFilterExpression: { status: { $in: ["pending", "accepted"] } },
        name: "one_active_order_per_customer_item_date",
      },
    ]),
    database
      .collection("transactions")
      .createIndex({ stripeEventId: 1 }, { unique: true, sparse: true }),
    database
      .collection("transactions")
      .createIndex({ stripeSessionId: 1 }, { unique: true, sparse: true }),
    database
      .collection("reviews")
      .createIndex({ itemId: 1, userId: 1 }, { unique: true }),
  ]);
}

export { client as mongoClient, DB_NAME };
