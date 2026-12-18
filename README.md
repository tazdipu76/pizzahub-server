# PizzaHub Server

Express API for the PizzaHub pizza ordering & delivery marketplace.
Better Auth lives **only** in the Next.js client. This server contains no
Better Auth code: it verifies Better Auth JWTs through JWKS using `jose`,
then authorizes every request from the MongoDB user record.

## Run locally

```bash
cp .env.example .env   # fill in values
npm install
npm run dev            # nodemon, port 8000 by default
npm start              # production
node scripts/smoke.mjs # health / menu / auth-rejection checks
```

## Environment variables

See `.env.example`: `MONGODB_URI`, `MONGODB_DATABASE`, `CLIENT_URL`,
`FRONTEND_URL`, `AUTH_JWKS_URL`, `AUTH_ISSUER`, `AUTH_AUDIENCE`,
`AUTH_JWT_ALGORITHM`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`,
`STRIPE_PRICE_ID`, `IMGBB_API_KEY`, `PORT`, `NODE_ENV`.

## Authentication (JWT/JWKS)

1. User signs in via Better Auth in Next.js (`/api/auth/*`).
2. Frontend calls `authClient.token()` (JWT Client Plugin) and sends
   `Authorization: Bearer <JWT>` to this API.
3. `lib/auth.js` verifies signature, issuer, audience, expiry and algorithm
   (EdDSA by default) with `createRemoteJWKSet` + `jwtVerify` from `jose`.
4. The `sub` claim is looked up in the Better Auth `user` collection;
   blocked users are rejected; role/subscription come from MongoDB only.

Middleware: `authenticateJWT`, `requireCustomer`, `requireVendor`,
`requireAdmin`, `requirePremium` (in `routes/users.js` profile APIs the
role/subscription/block fields can never be self-edited).

## API groups

| Group | Endpoints |
|---|---|
| Public menu | `GET /api/menu` (search, category, location, sort=price_asc\|price_desc\|newest, featured=true, page, limit), `GET /api/menu/:id` |
| Users/profile | `GET/PATCH /api/users/me`, `GET /api/users/admin/list`, `GET /api/users/admin/:id`, `PATCH /api/users/admin/:id/block` |
| Vendor | `GET /api/vendor/stats`, `POST/GET/PATCH/DELETE /api/vendor/menu[/:id]` (ImgBB upload, free-plan limit of 3 active items), `GET /api/vendor/orders`, `PATCH /api/vendor/orders/:id/status` |
| Customer orders | `POST /api/orders`, `GET /api/orders/my`, `PATCH /api/orders/:id/cancel` |
| Admin | `GET /api/admin/overview`, `GET /api/admin/menu`, `PATCH /api/admin/menu/:id/status`, `DELETE /api/admin/menu/:id`, `GET /api/admin/orders`, `GET /api/admin/transactions` (read-only) |
| Payments | `POST /api/vendor/subscription/checkout`, `GET /api/vendor/subscription`, `POST /webhooks/stripe` |
| Uploads/reviews/favorites | `POST /api/uploads/image`, `GET/POST /api/reviews`, `GET /api/favorites`, `POST /api/favorites/:itemId` |

## Stripe subscription flow

Premium uses Stripe Checkout in `subscription` mode with the assignment
Price ID `price_1Uo1giKAYpLLu7v5C56JfbRr`. The webhook endpoint verifies the
signature with `STRIPE_WEBHOOK_SECRET`, is idempotent via the unique
`stripeEventId` index on `transactions`, and only then sets
`subscriptionPlan: "premium"` + `subscriptionExpiresAt` (+30 days).
`customer.subscription.deleted` downgrades to free. Customers never use
Stripe for pizza orders.

## MongoDB

One `MongoClient` singleton (`lib/db.js`) with a cached connect promise that
is cleared only on failure; closed only on graceful shutdown. Collections:
Better Auth `user/session/account/jwks`, plus `menuItems`, `orders`,
`transactions`, `reviews`. Indexes are ensured at startup.

## Seed demo menu

```bash
SEED_VENDOR_ID=<vendor user _id> node scripts/seed-menu.mjs
```
