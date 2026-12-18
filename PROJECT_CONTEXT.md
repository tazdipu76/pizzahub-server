# PizzaHub Server — Project Context

## Architecture
Express 5 API. Better Auth is **never** imported here. JWTs issued by the
Next.js Better Auth JWT plugin are verified with `jose`
(`createRemoteJWKSet` + `jwtVerify`, issuer/audience/algorithm pinned).
Authorization always reads the user document from MongoDB.

## Structure
- `index.js` — CORS, raw Stripe webhook mount (before JSON parsing),
  rate limiting, route mounts, central error handler, graceful shutdown.
- `lib/db.js` — single MongoClient singleton, cached promise cleared only
  on failure, `ensureIndexes`. Closed only on SIGINT/SIGTERM.
- `lib/auth.js` — `authenticateJWT`, `requireRole/Customer/Vendor/Admin`,
  `requirePremium`; attaches `req.user` incl. `effectivePlan`.
- `lib/helpers.js` — categories, free-plan limit (3), pagination, premium check.
- `lib/imgbb.js` — multer memory upload (5MB, jpeg/png/webp/gif) + ImgBB.
- `lib/stripe.js` — cached Stripe client, assignment Price ID.
- `routes/` — `menu.js` (public), `vendor.js`, `orders.js`, `admin.js`,
  `users.js`, `payments.js` (checkout + webhook), `uploads.js`
  (ImgBB, reviews, favorites).

## MongoDB (actual, verified)
Database `wedding-planner` (existing Better Auth data preserved):
`user` (string `_id`: sub), `session`, `account`, `jwks`, plus business
collections `menuItems`, `orders`, `transactions`, `reviews`.
Root cause of historical `MongoTopologyClosedError`: duplicate clients and
per-request connection handling in the old monolith. Fixed structurally by
one singleton client; no `client.close()` per request anywhere (grep-verified).

## Key rules enforced server-side
- Vendors: own items only; new items `status:"pending"`; material edits to
  approved items revert to pending; free plan max 3 active items.
- Customers: order approved+active items only; price/vendor taken from DB;
  one active order per customer/item/date (partial unique index).
- Orders: vendor accepts/rejects pending once; customer cancels pending only.
- Admins: approve/reject/delete menu items; transactions are read-only.
- Premium: activated only by signature-verified Stripe webhook
  (`checkout.session.completed`), idempotent on `stripeEventId`.
