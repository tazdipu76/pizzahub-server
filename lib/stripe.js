import Stripe from "stripe";

// Premium Price ID must be configured via STRIPE_PRICE_ID (no hard-coded
// fallback, so the wrong/old price can never be charged silently).
export function premiumPriceId() {
  return process.env.STRIPE_PRICE_ID || null;
}

let cached = null;
export function getStripe() {
  const secretKey = process.env.STRIPE_SECRET_KEY;
  if (!secretKey) return null;
  if (!cached) cached = new Stripe(secretKey);
  return cached;
}

export function frontendUrl() {
  return (process.env.FRONTEND_URL || process.env.CLIENT_URL || "http://localhost:3000").replace(/\/$/, "");
}
