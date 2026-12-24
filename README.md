# PizzaHub — Server

<p align="center">
  <strong>PizzaHub Express API</strong><br />
  Backend services for a role-based pizza ordering and delivery marketplace
</p>

<p align="center">
  <a href="https://pizzahub-client-swart.vercel.app/"><strong>🚀 View Live Website</strong></a>
  &nbsp;·&nbsp;
  <a href="https://github.com/tazdipu76/pizzahub-client">Client Repository</a>
  &nbsp;·&nbsp;
  <a href="https://github.com/tazdipu76/pizzahub-server">Server Repository</a>
</p>

---

## Overview

PizzaHub Server is the Express API for the PizzaHub marketplace. Authentication is handled by Better Auth in the separate Next.js client. This server verifies Better Auth JWTs through the JWKS endpoint using `jose`, then authorizes requests using the corresponding MongoDB user record.

The backend is responsible for marketplace business logic, data access, role and ownership checks, image uploads, and Stripe payment processing.

## Features

- Public menu API with search, filters, sorting, and pagination.
- Customer order creation, history, and pending-order cancellation.
- Vendor menu CRUD and image upload through ImgBB.
- Vendor order management.
- Admin user management and menu moderation.
- Reviews and ratings.
- Customer favorites/wishlist.
- Stripe Checkout for vendor Premium upgrades.
- Stripe webhook signature verification and idempotent event handling.
- JWT authentication and role-based authorization.
- Request validation and resource ownership checks.

## Technology Stack

| Package / Technology | Purpose |
|---|---|
| Express 5 | HTTP API framework |
| MongoDB | Database |
| `jose` | JWT verification through JWKS |
| Stripe | Checkout and webhook integration |
| CORS | Cross-origin request configuration |
| `express-rate-limit` | Request rate limiting |
| Multer | Multipart upload handling |
| dotenv | Environment variable loading |
| Nodemon | Development auto-restart |

## API Groups

| Group | Endpoints |
|---|---|
| Public menu | `GET /api/menu`, `GET /api/menu/:id` |
| Users and profile | `GET/PATCH /api/users/me`, `GET /api/users/admin/list`, `GET /api/users/admin/:id`, `PATCH /api/users/admin/:id/block` |
| Vendor | `GET /api/vendor/stats`, `POST/GET/PATCH/DELETE /api/vendor/menu[/:id]`, `GET /api/vendor/orders`, `PATCH /api/vendor/orders/:id/status` |
| Customer orders | `POST /api/orders`, `GET /api/orders/my`, `PATCH /api/orders/:id/cancel` |
| Admin | `GET /api/admin/overview`, `GET /api/admin/menu`, `PATCH /api/admin/menu/:id/status`, `DELETE /api/admin/menu/:id`, `GET /api/admin/orders`, `GET /api/admin/transactions` |
| Payments | `POST /api/vendor/subscription/checkout`, `POST /api/vendor/subscription/verify-checkout`, `GET /api/vendor/subscription`, `POST /webhooks/stripe` |
| Uploads, reviews, favorites | `POST /api/uploads/image`, `GET/POST /api/reviews`, `GET /api/favorites`, `POST /api/favorites/:itemId` |

## Authentication and Authorization

The authentication flow is:

1. The user signs in through Better Auth in the Next.js client.
2. The frontend calls `authClient.token()` to obtain a JWT.
3. The frontend sends the token to this API using `Authorization: Bearer <JWT>`.
4. `lib/auth.js` verifies the token using `createRemoteJWKSet` and `jwtVerify` from `jose`.
5. The JWT `sub` is used to find the corresponding user in the MongoDB `user` collection.
6. Blocked users are rejected. Role and subscription information are read from MongoDB, not trusted from frontend input.

The authentication middleware includes:

- `authenticateJWT`
- `requireCustomer`
- `requireVendor`
- `requireAdmin`
- `requirePremium`

Missing or invalid tokens return `401 Unauthorized`. Authenticated users who lack the required role or resource ownership return `403 Forbidden`.

Protected handlers also verify resource ownership before updates or deletions.

## Menu Search, Filtering, and Sorting

`GET /api/menu` supports the following query parameters:

| Parameter | Purpose |
|---|---|
| `search` | Search menu item names |
| `category` | Filter by category |
| `location` | Filter by location |
| `sort` | `newest`, `price_asc`, or `price_desc` |
| `featured` | Request featured results |
| `page` | Pagination page |
| `limit` | Number of results per page |

The menu route returns only approved and active items. Search and filtering are handled server-side, and results are paginated.

Sort mappings:

- `price_asc` → `{ price: 1 }`
- `price_desc` → `{ price: -1 }`
- `newest` → `{ createdAt: -1 }`

## Stripe Payment Flow

Vendors can use Stripe Checkout to upgrade to Premium. The backend uses the configured Stripe Price ID and processes Stripe webhook events.

Payment security includes:

- Webhook signature verification using `STRIPE_WEBHOOK_SECRET`.
- Idempotent event processing using the unique `stripeEventId` index on transactions.
- Vendor ownership verification through checkout session metadata.
- Premium activation only after trusted server-side webhook/session verification.
- Subscription changes and expiration handled through Stripe webhook events.

The mode follows the configured Stripe Price: a recurring price uses subscription checkout (access until the current period end); a one-time price uses a one-time payment granting 30 days of Premium access. Both flows are verified server-side (paid status, price, amount, currency, and session ownership) in `verify-checkout` and re-verified in the webhook, with session-based idempotency so a payment activates Premium only once. Legacy Lifetime Premium accounts keep their never-expiring access. The `customer.subscription.deleted` event downgrades the vendor to the Free plan.

Customers do not pay for pizza orders through Stripe; they pay the vendor on delivery.

For testing, use Stripe's test card `4242 4242 4242 4242`, any future expiration date, and any CVC.

## MongoDB

The server uses a shared `MongoClient` instance. The connection promise is cached and cleared on failure; the client is closed only during graceful shutdown.

Collections documented for the application:

- Better Auth: `user`, `session`, `account`, `jwks`
- Marketplace: `menuItems`, `orders`, `transactions`, `reviews`

Indexes are ensured during startup.

## Environment Variables

Create a `.env` file in the server project root. Do not commit it to Git.

| Variable | Description | Required |
|---|---|---|
| `PORT` | Server port; defaults to `8000` | No |
| `NODE_ENV` | `development` or `production` | No |
| `MONGODB_URI` | MongoDB connection string | Yes |
| `MONGODB_DATABASE` | MongoDB database name | Yes |
| `CLIENT_URL` | Deployed or local Next.js client origin | Yes |
| `FRONTEND_URL` | Frontend origin used for CORS | Yes |
| `AUTH_JWKS_URL` | Better Auth JWKS endpoint | Yes |
| `AUTH_ISSUER` | Expected JWT issuer | Yes |
| `AUTH_AUDIENCE` | Expected JWT audience | Yes |
| `AUTH_JWT_ALGORITHM` | JWT algorithm, e.g. `EdDSA` | Yes |
| `STRIPE_SECRET_KEY` | Stripe secret key | Yes |
| `STRIPE_WEBHOOK_SECRET` | Stripe webhook signing secret | Yes |
| `STRIPE_PRICE_ID` | Stripe Premium Price ID | Yes |
| `IMGBB_API_KEY` | ImgBB API key | Yes |

> **Security:** Keep `.env`, Stripe secret keys, webhook secrets, MongoDB credentials, and ImgBB API keys out of source control.

## Getting Started

### Prerequisites
- Node.js and npm
- MongoDB database
- Client application configured with Better Auth

### 1. Clone the repository

```bash
git clone https://github.com/tazdipu76/pizzahub-server.git
cd pizzahub-server
```

### 2. Install dependencies

```bash
npm install
```

### 3. Configure environment variables

Create `.env` using the variable reference above and provide the correct values for your environment.

### 4. Run in development

```bash
npm run dev
```

The server uses port `8000` by default.

### 5. Run in production

```bash
npm start
```

### 6. Run smoke checks

```bash
node scripts/smoke.mjs
```

## Seed Demo Menu

To seed menu items for a vendor, provide the vendor's MongoDB user ID:

```bash
SEED_VENDOR_ID=<vendor-user-id> node scripts/seed-menu.mjs
```

## Deployment

Deploy the Express server to a Node.js hosting provider or a supported serverless platform. Configure all required environment variables in the hosting provider.

The Stripe webhook must be publicly reachable at:

```text
https://<your-server-domain>/webhooks/stripe
```

Set `AUTH_JWKS_URL` to the deployed client's Better Auth JWKS endpoint and configure `CLIENT_URL` and `FRONTEND_URL` with the correct frontend origin.

After deployment, verify:
- The API is reachable.
- CORS allows the deployed client origin.
- The Better Auth JWKS endpoint is reachable by the server.
- Protected endpoints reject missing or invalid JWTs.
- Stripe webhook signature verification succeeds.
- Production routes do not return unexpected 404 or 504 errors.

## Project Links

- **Live website:** https://pizzahub-client-swart.vercel.app/
- **Client repository:** https://github.com/tazdipu76/pizzahub-client
- **Server repository:** https://github.com/tazdipu76/pizzahub-server
