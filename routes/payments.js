import { Router } from "express";
import { MongoServerError } from "mongodb";
import { authenticateJWT, requireVendor } from "../lib/auth.js";
import { getDb } from "../lib/db.js";
import { asyncHandler, isPremiumActive, userFilter } from "../lib/helpers.js";
import { frontendUrl, getStripe, premiumPriceId } from "../lib/stripe.js";

export const checkoutRouter = Router();

const PREMIUM_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

function premiumExpiresAt(price, subscription) {
  const periodEnd =
    subscription?.current_period_end ||
    subscription?.items?.data?.[0]?.current_period_end;
  if (price.type === "recurring" && periodEnd) {
    return new Date(periodEnd * 1000);
  }
  return new Date(Date.now() + PREMIUM_DAYS * DAY_MS);
}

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

// Flexible Premium checkout: the configured Stripe Price decides the mode.
// A recurring price creates a subscription checkout; a one-time price
// creates a one-time payment that grants 30 days of Premium access.
// (Legacy Lifetime Premium users keep their never-expiring access.)
checkoutRouter.post("/checkout", authenticateJWT, requireVendor, async (req, res, next) => {
  try {
    const stripe = getStripe();
    if (!stripe) return res.status(500).json({ error: "Stripe is not configured" });
    const priceId = premiumPriceId();
    if (!priceId) return res.status(500).json({ error: "Premium price is not configured" });
    if (isPremiumActive(req.user)) return res.status(400).json({ error: "Already on an active Premium plan" });

    const price = await stripe.prices.retrieve(priceId);
    if (!price.active) return res.status(500).json({ error: "Premium price is not active" });
    const mode = price.type === "recurring" ? "subscription" : "payment";

    const origin = frontendUrl();
    const session = await stripe.checkout.sessions.create({
      mode,
      allowed_payment_method_types: ["card"],
      customer_email: req.user.email,
      line_items: [{ price: priceId, quantity: 1 }],
      metadata: { vendorId: req.userId, email: req.user.email || "" },
      success_url: `${origin}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}/payment/cancel`,
    });
    res.json({ url: session.url, sessionId: session.id });
  } catch (err) {
    next(err);
  }
});

// Validate a retrieved Checkout Session against the configured Premium price
// and the paying vendor. Returns { ok } or { ok:false, status, error }.
// Fully verifies payment state, price, amount and currency server-side.
async function validateCheckoutSession(stripe, session, vendorId) {
  if (!["payment", "subscription"].includes(session.mode)) {
    return { ok: false, status: 400, error: "Unsupported Checkout Session mode" };
  }
  if (String(session.metadata?.vendorId || "") !== String(vendorId)) {
    return { status: 403, error: "Checkout session does not belong to your account" };
  }
  const priceId = session.line_items?.data?.[0]?.price?.id;
  const expectedPriceId = premiumPriceId();
  if (!expectedPriceId) return { status: 500, error: "Premium price is not configured" };
  if (priceId && priceId !== expectedPriceId) {
    return { status: 400, error: "Checkout session does not match the Premium plan" };
  }

  const expectedPrice = await stripe.prices.retrieve(expectedPriceId);
  if (!expectedPrice.active) {
    return { status: 400, error: "Premium price is not active" };
  }
  const expectedMode = expectedPrice.type === "recurring" ? "subscription" : "payment";
  if (session.mode !== expectedMode) {
    return { status: 400, error: "Checkout session mode does not match the Premium price" };
  }
  if (
    session.amount_total !== expectedPrice.unit_amount ||
    session.currency !== expectedPrice.currency
  ) {
    return { status: 400, error: "Checkout amount does not match the Premium price" };
  }

  const customerId =
    typeof session.customer === "string" ? session.customer : session.customer?.id || null;
  const subscription =
    session.subscription && typeof session.subscription === "object" ? session.subscription : null;
  const subscriptionId =
    typeof session.subscription === "string" ? session.subscription : subscription?.id || null;

  if (session.mode === "payment") {
    if (session.payment_status !== "paid") {
      return { status: 400, error: "Payment has not been completed" };
    }
    const paymentIntent =
      session.payment_intent && typeof session.payment_intent === "object" ? session.payment_intent : null;
    if (
      !paymentIntent?.id ||
      paymentIntent.status !== "succeeded" ||
      paymentIntent.amount_received !== expectedPrice.unit_amount ||
      paymentIntent.currency !== expectedPrice.currency
    ) {
      return { status: 400, error: "Payment Intent is not successfully completed" };
    }
    return {
      ok: true,
      price: expectedPrice,
      priceId: expectedPriceId,
      customerId,
      subscriptionId: null,
      paymentIntentId: paymentIntent.id,
      subscription: null,
    };
  }

  // Subscription mode: require a paid session and an active subscription.
  if (session.payment_status !== "paid" && session.status !== "complete") {
    return { status: 400, error: "Payment has not been completed" };
  }
  if (subscription && !["active", "trialing"].includes(subscription.status)) {
    return { status: 400, error: "Subscription is not active" };
  }
  return {
    ok: true,
    price: expectedPrice,
    priceId: expectedPriceId,
    customerId,
    subscriptionId,
    paymentIntentId: null,
    subscription,
  };
}

// Activate Premium for a verified session. Idempotency is session-based:
// the transaction is keyed by the Checkout Session ID (`checkout:<id>` on
// the unique stripeEventId index, plus a unique stripeSessionId index), so
// verify-checkout and the webhook can never create duplicate transactions
// or extend Premium twice for the same payment. Returns true when this call
// performed the activation, false when it was already recorded.
async function activatePremium(db, session, validated) {
  const vendorId = String(session.metadata.vendorId);
  const subscriptionId = validated.subscriptionId || null;
  const expiresAt = premiumExpiresAt(validated.price, validated.subscription);

  let inserted = true;
  try {
    await db.collection("transactions").insertOne({
      stripeEventId: `checkout:${session.id}`,
      stripeSessionId: session.id,
      stripeSubscriptionId: subscriptionId,
      sessionId: session.id,
      vendorId,
      plan: "premium",
      mode: session.mode,
      amount: (session.amount_total || 0) / 100,
      amountCents: session.amount_total || 0,
      currency: session.currency || "usd",
      status: "succeeded",
      priceId: validated.priceId,
      paymentIntentId: validated.paymentIntentId || null,
      subscriptionExpiresAt: expiresAt,
      createdAt: new Date(),
    });
  } catch (err) {
    if (err instanceof MongoServerError && err.code === 11000) inserted = false;
    else throw err;
  }
  // Belt-and-suspenders for rows recorded before the session index existed.
  if (inserted) {
    const prior = await db.collection("transactions").findOne({
      _id: { $nin: [] },
      stripeEventId: { $ne: `checkout:${session.id}` },
      $or: [{ stripeSessionId: session.id }, { sessionId: session.id }],
    });
    if (prior) {
      await db
        .collection("transactions")
        .deleteOne({ stripeEventId: `checkout:${session.id}` })
        .catch(() => {});
      return false;
    }
  }
  if (!inserted) return false;

  await db.collection("user").updateOne(userFilter(vendorId), {
    $set: {
      subscriptionPlan: "premium",
      // New purchases are time-limited (30 days for one-time payments,
      // the billing period for subscriptions). Legacy Lifetime users are
      // never touched by this path (callers check first / webhook inserts
      // for a legacy user still only record the transaction).
      lifetimePremium: false,
      subscriptionExpiresAt: expiresAt,
      stripeCustomerId: validated.customerId,
      stripePaymentIntentId: validated.paymentIntentId || null,
      stripeCheckoutSessionId: session.id,
      stripeSubscriptionId: subscriptionId,
      updatedAt: new Date(),
    },
  });
  return true;
}

// Return-based verification: after Stripe redirects the browser back, the
// client supplies ONLY the Checkout Session ID. Everything security-relevant
// is re-fetched from Stripe with the server key and cross-checked against
// the authenticated vendor before activation. Safe to call repeatedly.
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
        expand: ["line_items", "payment_intent", "subscription"],
      });
    } catch {
      return res.status(400).json({ error: "Checkout session not found" });
    }

    const validated = await validateCheckoutSession(stripe, session, req.userId);
    if (!validated.ok) {
      return res.status(validated.status || 400).json({ error: validated.error });
    }

    const db = await getDb();

    // Legacy Lifetime Premium users: never overwrite their access or
    // purchase record with a new time-limited grant.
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

    const activated = await activatePremium(db, session, validated);
    const expiresAt = premiumExpiresAt(validated.price, validated.subscription);

    res.json({
      verified: true,
      alreadyVerified: !activated,
      subscriptionPlan: "premium",
      subscriptionExpiresAt: expiresAt,
      lifetimePremium: false,
      isPremium: true,
    });
  } catch (err) {
    next(err);
  }
});

// Mounted with express.raw() in index.js BEFORE express.json() so the raw
// body bytes are intact for signature verification. The session is
// re-retrieved from Stripe and fully re-validated (paid, price, amount,
// currency, ownership) before any activation — the event payload alone
// never grants Premium.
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
      const eventSession = event.data.object;
      const vendorId = eventSession.metadata?.vendorId;
      if (vendorId) {
        let session;
        try {
          session = await stripe.checkout.sessions.retrieve(eventSession.id, {
            expand: ["line_items", "payment_intent", "subscription"],
          });
        } catch {
          return res.status(500).json({ error: "Webhook processing failed" });
        }

        const validated = await validateCheckoutSession(stripe, session, vendorId);
        if (!validated.ok) {
          // Do not activate on an unverified/invalid session; ack so Stripe
          // does not retry a permanently invalid event forever.
          return res.json({ received: true, ignored: true });
        }

        const freshUser = await db.collection("user").findOne(userFilter(vendorId));
        if (freshUser?.lifetimePremium || freshUser?.premiumPurchasedAt) {
          // Legacy Lifetime user: record nothing new, downgrade nothing.
          return res.json({ received: true });
        }

        await activatePremium(db, session, validated);
      }
    }

    if (event.type === "customer.subscription.deleted" || event.type === "customer.subscription.updated") {
      const sub = event.data.object;
      const periodEnd = sub.current_period_end ? new Date(sub.current_period_end * 1000) : null;
      const cancelled = event.type === "customer.subscription.deleted";
      const filter = sub.id
        ? { stripeSubscriptionId: sub.id, lifetimePremium: { $ne: true } }
        : sub.customer
          ? { stripeCustomerId: sub.customer, lifetimePremium: { $ne: true } }
          : null;
      if (filter) {
        await db.collection("user").updateMany(filter, {
          $set: {
            subscriptionPlan: cancelled ? "free" : "premium",
            subscriptionExpiresAt: cancelled ? new Date() : periodEnd,
            updatedAt: new Date(),
          },
        });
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
