import { Router } from "express";
import { MongoServerError } from "mongodb";
import { authenticateJWT, requireVendor } from "../lib/auth.js";
import { getDb } from "../lib/db.js";
import { asyncHandler, isPremiumActive, userFilter } from "../lib/helpers.js";
import { frontendUrl, getStripe, premiumPriceId } from "../lib/stripe.js";

export const checkoutRouter = Router();

checkoutRouter.get("/", authenticateJWT, requireVendor, asyncHandler(async (req, res) => {
  const db = await getDb();
  const transactions = await db.collection("transactions")
    .find({ vendorId: req.userId }).sort({ createdAt: -1 }).limit(20).toArray();
  res.json({
    subscriptionPlan: req.user.effectivePlan,
    subscriptionExpiresAt: req.user.subscriptionExpiresAt || null,
    isPremium: isPremiumActive(req.user),
    transactions,
  });
}));

checkoutRouter.post("/checkout", authenticateJWT, requireVendor, async (req, res, next) => {
  try {
    const stripe = getStripe();
    if (!stripe) return res.status(500).json({ error: "Stripe is not configured" });
    if (isPremiumActive(req.user)) return res.status(400).json({ error: "Already on an active Premium plan" });

    const origin = frontendUrl();
    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      payment_method_types: ["card"],
      customer_email: req.user.email,
      line_items: [{ price: premiumPriceId(), quantity: 1 }],
      metadata: { vendorId: req.userId, email: req.user.email || "" },
      success_url: `${origin}/dashboard/vendor?subscription=success`,
      cancel_url: `${origin}/dashboard/vendor?subscription=cancelled`,
    });
    res.json({ url: session.url, sessionId: session.id });
  } catch (err) {
    next(err);
  }
});

// Mounted with express.raw() in index.js BEFORE express.json() so the raw
// body bytes are intact for signature verification. Premium is activated
// ONLY here, never from a frontend success redirect.
export async function stripeWebhook(req, res) {
  const stripe = getStripe();
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!stripe || !webhookSecret) return res.status(500).json({ error: "Stripe webhook is not configured" });

  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers["stripe-signature"], webhookSecret);
  } catch {
    return res.status(400).json({ error: "Invalid webhook signature" });
  }

  try {
    const db = await getDb();
    if (event.type === "checkout.session.completed") {
      const session = event.data.object;
      const vendorId = session.metadata?.vendorId;
      if (vendorId) {
        // Idempotency: unique stripeEventId index; a replay hits 11000.
        try {
          await db.collection("transactions").insertOne({
            stripeEventId: event.id,
            sessionId: session.id,
            vendorId: String(vendorId),
            plan: "premium",
            amount: (session.amount_total || 0) / 100,
            currency: session.currency || "usd",
            status: session.payment_status === "paid" ? "succeeded" : "pending",
            priceId: premiumPriceId(),
            createdAt: new Date(),
          });
        } catch (err) {
          if (!(err instanceof MongoServerError && err.code === 11000)) throw err;
        }
        const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
        await db.collection("user").updateOne(
          userFilter(vendorId),
          {
            $set: {
              subscriptionPlan: "premium",
              subscriptionExpiresAt: expiresAt,
              stripeCustomerId: session.customer || null,
              stripeSubscriptionId: session.subscription || null,
              updatedAt: new Date(),
            },
          },
        );
      }
    }

    if (event.type === "customer.subscription.deleted" || event.type === "customer.subscription.updated") {
      const sub = event.data.object;
      const periodEnd = sub.current_period_end ? new Date(sub.current_period_end * 1000) : null;
      const cancelled = event.type === "customer.subscription.deleted";
      if (sub.customer) {
        await db.collection("user").updateMany(
          { stripeCustomerId: sub.customer },
          {
            $set: {
              subscriptionPlan: cancelled ? "free" : "premium",
              subscriptionExpiresAt: cancelled ? new Date() : periodEnd,
              updatedAt: new Date(),
            },
          },
        );
      }
    }

    if (event.type === "invoice.payment_failed") {
      const invoice = event.data.object;
      try {
        await db.collection("transactions").insertOne({
          stripeEventId: event.id,
          sessionId: invoice.id,
          vendorId: "",
          amount: (invoice.amount_due || 0) / 100,
          currency: invoice.currency || "usd",
          status: "failed",
          createdAt: new Date(),
        });
      } catch (err) {
        if (!(err instanceof MongoServerError && err.code === 11000)) throw err;
      }
    }

    return res.json({ received: true });
  } catch {
    return res.status(500).json({ error: "Webhook processing failed" });
  }
}
