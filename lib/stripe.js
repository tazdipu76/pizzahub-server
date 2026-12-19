import Stripe from "stripe";

// One-time Lifetime Premium Price ID (existing one-time price on the PizzaHub
// product in the Stripe account; the recurring monthly price must NOT be used
// for the lifetime model). Overridden by STRIPE_PRICE_ID when configured.
export const PREMIUM_PRICE_ID = "price_1Uo1giKAYpLLu7v5C56JfbRr";

let cached = null;
export function getStripe() {
  const secretKey = process.env.STRIPE_SECRET_KEY;
  if (!secretKey) return null;
  if (!cached) cached = new Stripe(secretKey);
  return cached;
}

export function premiumPriceId() {
  return process.env.STRIPE_PRICE_ID || PREMIUM_PRICE_ID;
}

export function frontendUrl() {
  return (process.env.FRONTEND_URL || process.env.CLIENT_URL || "http://localhost:3000").replace(/\/$/, "");
}
