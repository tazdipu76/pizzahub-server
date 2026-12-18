// Seed demo menu items for an existing vendor account.
// Usage: SEED_VENDOR_ID=<better-auth user _id> node scripts/seed-menu.mjs
// Items are inserted as APPROVED + active so the homepage/browse pages have
// content. Real vendor submissions still start as "pending" via the API.
import "dotenv/config";
import { MongoClient, ObjectId } from "mongodb";

const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
const dbName = process.env.MONGODB_DATABASE || process.env.DB_NAME || "wedding-planner";
const vendorId = process.env.SEED_VENDOR_ID;
if (!uri) throw new Error("MONGODB_URI is not configured");
if (!vendorId) throw new Error("SEED_VENDOR_ID is required (a vendor user's _id)");

const samples = [
  ["Margherita Blast", "Classic Pizzas", "San Marzano tomato, fresh mozzarella and basil on a wood-fired crust.", 12.99, "Dhaka"],
  ["Garden Veggie Supreme", "Vegetarian Pizzas", "Bell peppers, mushrooms, red onion, sweet corn and olives.", 13.5, "Chattogram"],
  ["Meat Lovers Feast", "Meat Lovers", "Pepperoni, smoked chicken, beef crumbles and mozzarella.", 16.99, "Dhaka"],
  ["Truffle Shuffle Gourmet", "Specialty / Gourmet Pizzas", "Truffle cream, wild mushrooms, parmesan and rocket.", 19.99, "Sylhet"],
  ["Garlic Knots Basket", "Sides & Appetizers", "Golden garlic knots with marinara dip.", 6.5, "Khulna"],
  ["Choco Lava Cake", "Beverages & Desserts", "Warm chocolate lava cake with vanilla scoop.", 7.99, "Dhaka"],
];

const client = new MongoClient(uri);
try {
  await client.connect();
  const db = client.db(dbName);
  const vendor = await db
    .collection("user")
    .findOne(ObjectId.isValid(vendorId) ? { $or: [{ _id: new ObjectId(vendorId) }, { _id: String(vendorId) }] } : { _id: String(vendorId) });
  if (!vendor) throw new Error(`No user found with _id=${vendorId}`);
  const now = new Date();
  const docs = samples.map(([itemName, category, description, price, location]) => ({
    vendorId: String(vendorId),
    itemName, category, description, price, location,
    images: ["https://images.unsplash.com/photo-1513104890138-7c749659a591?auto=format&fit=crop&w=900&q=80"],
    isActive: true,
    isVendorPremium: vendor.subscriptionPlan === "premium",
    status: "approved",
    createdAt: now, updatedAt: now,
  }));
  const result = await db.collection("menuItems").insertMany(docs);
  console.log(`Inserted ${result.insertedCount} menu items for vendor ${vendor.email}`);
} finally {
  await client.close();
}
