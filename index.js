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