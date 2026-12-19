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
    lifetimePremium: Boolean(req.user.lifetimePremium || req.user.premiumPurchasedAt),
    premiumPurchasedAt: req.user.premiumPurchasedAt || null,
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
      mode: "payment",
      allowed_payment_method_types: ["card"],
      customer_email: req.user.email,
      line_items: [{ price: premiumPriceId(), quantity: 1 }],
      metadata: { vendorId: req.userId, email: req.user.email || "" },
      success_url: `${origin}/dashboard/vendor?subscription=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}/dashboard/vendor?subscription=cancelled`,
    });
    res.json({ url: session.url, sessionId: session.id });
  } catch (err) {
    next(err);
  }
});

// Return-based lifetime verification (no webhook secret required): after
// Stripe redirects the browser back, the client supplies ONLY the Checkout
// Session ID. Everything security-relevant is re-fetched from Stripe with
// the server key and cross-checked against the authenticated vendor before
// one-time Lifetime Premium activation (mode "payment", never expires).
// Idempotent: the transaction's deterministic stripeEventId makes replays
// no-ops (no duplicate transaction, no duplicate lifetime purchase).
checkoutRouter.post("/verify-checkout", authenticateJWT, requireVendor, async (req, res, next) => {
  try {
    const stripe = getStripe();
    if (!stripe) return res.status(500).json({ error: "Stripe is not configured" });

    const sessionId = typeof req.body?.sessionId === "string" ? req.body.sessionId.trim() : "";
    if (!/^cs_(test|live)_[A-Za-z0-9]+$/.test(sessionId)) {
      return res.status(400).json({ error: "Invalid Checkout Session ID" });
    }

    let session;
    try {
      session = await stripe.checkout.sessions.retrieve(sessionId, {
        expand: ["line_items", "payment_intent"],
      });
    } catch {
      return res.status(400).json({ error: "Checkout session not found" });
    }

    if (session.mode !== "payment") {
      return res.status(400).json({ error: "Checkout session is not a one-time payment" });
    }
    // Ownership first: a session minted for another vendor must never activate
    // this account, regardless of its payment state.
    if (String(session.metadata?.vendorId || "") !== req.userId) {
      return res.status(403).json({ error: "Checkout session does not belong to your account" });
    }
    if (session.payment_status !== "paid") {
      return res.status(400).json({ error: "Payment has not been completed" });
    }
    const priceId = session.line_items?.data?.[0]?.price?.id;
    if (priceId !== premiumPriceId()) {
      return res.status(400).json({ error: "Checkout session does not match the Lifetime Premium plan" });
    }
    // Server-side price truth: must be the configured one-time price, active,
    // and the session must have charged exactly that amount/currency.
    const expectedPrice = await stripe.prices.retrieve(premiumPriceId());
    if (!expectedPrice.active || expectedPrice.type !== "one_time") {
      return res.status(400).json({ error: "Lifetime Premium price is not configured as a one-time price" });
    }
    if (
      session.amount_total !== expectedPrice.unit_amount ||
      session.currency !== expectedPrice.currency
    ) {
      return res.status(400).json({ error: "Checkout amount does not match the Lifetime Premium price" });
    }
    const paymentIntent =
      session.payment_intent && typeof session.payment_intent === "object" ? session.payment_intent : null;
    if (
      !paymentIntent?.id ||
      paymentIntent.status !== "succeeded" ||
      paymentIntent.amount_received !== expectedPrice.unit_amount ||
      paymentIntent.currency !== expectedPrice.currency
    ) {
      return res.status(400).json({ error: "Payment Intent is not successfully completed" });
    }

    const customerId =
      typeof session.customer === "string" ? session.customer : session.customer?.id || null;

    const db = await getDb();

    // Already lifetime-Premium (via this session or any other): never create
    // a second lifetime transaction or overwrite the original purchase data.
    const freshUser = await db.collection("user").findOne(userFilter(req.userId));
    if (freshUser?.lifetimePremium || freshUser?.premiumPurchasedAt) {
      return res.json({
        verified: true,
        alreadyVerified: true,
        subscriptionPlan: "premium",
        subscriptionExpiresAt: null,
        lifetimePremium: true,
        isPremium: true,
      });
    }

    let inserted = true;
    try {
      await db.collection("transactions").insertOne({
        stripeEventId: `checkoutverify:${session.id}`,
        sessionId: session.id,
        vendorId: req.userId,
        plan: "premium",
        mode: "payment",
        lifetime: true,
        amount: (session.amount_total || 0) / 100,
        currency: session.currency || "usd",
        status: "succeeded",
        priceId,
        paymentIntentId: paymentIntent.id,
        createdAt: new Date(),
      });
    } catch (err) {
      if (err instanceof MongoServerError && err.code === 11000) inserted = false;
      else throw err;
    }

    if (inserted) {
      await db.collection("user").updateOne(userFilter(req.userId), {
        $set: {
          subscriptionPlan: "premium",
          lifetimePremium: true,
          premiumPurchasedAt: new Date(),
          subscriptionExpiresAt: null,
          stripeCustomerId: customerId,
          stripePaymentIntentId: paymentIntent.id,
          stripeCheckoutSessionId: session.id,
          stripeSubscriptionId: null,
          updatedAt: new Date(),
        },
      });
    }

    res.json({
      verified: true,
      alreadyVerified: !inserted,
      subscriptionPlan: "premium",
      subscriptionExpiresAt: null,
      lifetimePremium: true,
      isPremium: true,
    });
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
        // Payment-mode sessions grant lifetime Premium; legacy subscription
        // sessions keep their historical expiry behavior. Never downgrades a
        // lifetime user (update below only upgrades fields for new buyers).
        const isLifetimePayment = session.mode === "payment";
        const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
        await db.collection("user").updateOne(
          userFilter(vendorId),
          {
            $set: isLifetimePayment
              ? {
                  subscriptionPlan: "premium",
                  lifetimePremium: true,
                  premiumPurchasedAt: new Date(),
                  subscriptionExpiresAt: null,
                  stripeCustomerId: session.customer || null,
                  stripePaymentIntentId: session.payment_intent || null,
                  stripeCheckoutSessionId: session.id,
                  stripeSubscriptionId: null,
                  updatedAt: new Date(),
                }
              : {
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
          // Lifetime Premium is one-time-payment based: recurring-subscription
          // lifecycle events must never downgrade lifetime vendors.
          { stripeCustomerId: sub.customer, lifetimePremium: { $ne: true } },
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
