# PixelMart Server

Backend REST API for **PixelMart**, a digital product marketplace built with **Express 5**, **TypeScript**, **MongoDB**, **Better Auth**, **Cloudinary**, and **Stripe**.

---

## Live Site

| | URL |
|---|---|
| **Backend API (live URL)** | _deployment pending — paste the production API URL here before submission_ |
| **Frontend (live URL)** | _deployment pending — paste the production frontend URL here before submission_ |

> Replace both placeholders as soon as the deployment exists. During local
> development the API runs on `http://localhost:5000`.

---

## Features

- **Authentication & Role-Based Access**: Better Auth (`email/password` + optional `Google OAuth`) with `buyer`, `seller`, and `admin` roles, blocked-user session hooks, and immediate session revocation when an admin blocks an account.
- **Public Catalog**: Search, category, price range, minimum rating, file type, on-sale filtering, server-side sorting, and pagination for `approved` products with seller public info joins.
- **Seller Workflow**: Seller application & atomic admin approval, private digital product file upload (`pixelmart/products`, `resource_type: "raw"`, `type: "authenticated"`), public thumbnail upload (`pixelmart/thumbnails`), product CRUD, and real revenue/commission (`10%` platform / `90%` seller) ledgers.
- **Buyer Cart, Orders & Downloads**: Persistent MongoDB cart, immutable order snapshots with integer-cents totals, Stripe Checkout Session creation, raw-body webhook signature verification, server-side session confirmation, and short-lived signed Cloudinary download URLs for paid orders only.
- **Verified-Purchase Reviews**: Buyers can create, edit, and delete reviews only on products they have paid for; sellers can view product reviews; admins can soft-remove and restore reviews with audit reasons.
- **Admin Management & Analytics**: Pending product & seller application queues, user role & block management, read-only order and payment ledgers, review moderation, and MongoDB aggregation-based platform statistics.
- **AI Recommendations**: Optional server-side Google Gemini endpoint (`POST /api/ai/recommend`) constrained strictly to real approved products in MongoDB.

---

## Technology Stack

- **Runtime**: Node.js (ESM)
- **Framework**: Express 5 (`express`)
- **Language**: TypeScript (`tsc`, `tsx`)
- **Database**: MongoDB (`mongodb` driver)
- **Authentication**: Better Auth (`better-auth`, `@better-auth/mongo-adapter`)
- **File & Image Storage**: Cloudinary (`cloudinary`) + Multer (`multer`)
- **Payments**: Stripe (`stripe`) + optional SSLCommerz scaffold
- **Security**: Helmet (`helmet`), CORS (`cors`), magic-byte image validation, IP rate limiting on unauthenticated avatar uploads

---

## npm Packages

**Runtime dependencies**: `express`, `mongodb`, `better-auth`, `@better-auth/mongo-adapter`, `stripe`, `cloudinary`, `multer`, `cors`, `helmet`, `dotenv`.

**Dev dependencies**: `typescript`, `tsx`, `@types/express`, `@types/cors`, `@types/multer`, `@types/node`.

---

## Folder Structure

```text
pixelmart-server/
├── src/
│   ├── app.ts                      # Express app, CORS, Helmet, raw webhook mount, routes
│   ├── server.ts                   # DB connection, index bootstrap, HTTP server startup
│   ├── config/
│   │   ├── auth.ts                 # Better Auth config, Google OAuth, databaseHooks
│   │   ├── cloudinary.ts           # Cloudinary v2 SDK setup
│   │   ├── db.ts                   # MongoDB client & getDB()
│   │   ├── indexes.ts              # Startup index creation
│   │   ├── origins.ts              # CORS / trustedOrigins resolver
│   │   ├── sslcommerz.ts           # Optional SSLCommerz config
│   │   └── stripe.ts               # Stripe SDK & webhook secret helpers
│   ├── lib/
│   │   └── image.ts                # URL validation & magic-byte MIME detection
│   ├── middleware/
│   │   ├── authenticate.ts         # Session & blocked-user verification
│   │   ├── authorize.ts            # Role guard ("admin" | "seller" | "buyer")
│   │   └── upload.ts               # Multer memory storage (50 MB product / 5 MB image)
│   ├── modules/
│   │   ├── admin/                  # products, seller-applications, users, orders, payments, reviews, stats
│   │   ├── ai/                     # POST /api/ai/recommend
│   │   ├── buyer/                  # Buyer overview & purchased items
│   │   ├── cart/                   # Persistent buyer cart
│   │   ├── meta/                   # GET /api/auth-config
│   │   ├── orders/                 # Order creation, listing, detail, signed downloads
│   │   ├── payments/               # Stripe checkout/confirm/webhook + SSLCommerz scaffold
│   │   ├── products/               # Public catalog & product details
│   │   ├── reviews/                # Verified-purchase reviews & featured reviews
│   │   ├── seller/                 # Uploads, products CRUD, dashboard, sales, reviews
│   │   ├── seller-applications/    # Buyer -> Seller application submission
│   │   └── uploads/                # Public Cloudinary avatar & thumbnail uploads
│   └── scripts/
│       ├── promote-admin.ts        # Promote an existing user to admin
│       └── test-cloudinary.ts      # Cloudinary connectivity check
├── .env.example
├── package.json
└── tsconfig.json
```

---

## Installation

```bash
cd pixelmart-server
npm install
cp .env.example .env
```

Fill in the environment variables in `.env` (never commit `.env`).

---

## Environment Variables

| Variable | Required | Description |
|---|---|---|
| `PORT` | Yes | HTTP port (default `5000`) |
| `MONGODB_URI` | Yes | MongoDB connection string |
| `DATABASE_NAME` | Yes | MongoDB database name (e.g. `pixelmart`) |
| `BETTER_AUTH_SECRET` | Yes | Secret used to sign Better Auth sessions |
| `BETTER_AUTH_URL` | Yes | Browser-facing Better Auth base URL; use the frontend origin when `/api/*` is reverse-proxied (e.g. `http://localhost:5000` for local direct access) |
| `CLIENT_URL` | Yes | Primary frontend origin for CORS & redirects (`http://localhost:3000`) |
| `CLIENT_ORIGINS` | No | Comma-separated list of allowed frontend origins |
| `API_PUBLIC_URL` | No | Public API base URL for payment callbacks |
| `CLOUDINARY_CLOUD_NAME` | Yes | Cloudinary cloud name |
| `CLOUDINARY_API_KEY` | Yes | Cloudinary API key |
| `CLOUDINARY_API_SECRET` | Yes | Cloudinary API secret |
| `STRIPE_SECRET_KEY` | Yes (for payments) | Stripe secret key (`sk_test_...`) |
| `STRIPE_WEBHOOK_SECRET` | Yes (for webhooks) | Stripe webhook signing secret (`whsec_...`) |
| `GOOGLE_CLIENT_ID` | No | Google OAuth client ID (enables Google sign-in when paired with secret) |
| `GOOGLE_CLIENT_SECRET` | No | Google OAuth client secret |
| `GEMINI_API_KEY` | No | Enables AI recommendations via Google Gemini |
| `SSLCOMMERZ_STORE_ID` | No | Optional SSLCommerz sandbox store ID |
| `SSLCOMMERZ_STORE_PASSWD` | No | Optional SSLCommerz sandbox store password |
| `SSLCOMMERZ_IS_LIVE` | No | `false` for sandbox |
| `ADMIN_EMAIL` | No | Target email for `npm run admin:promote` |

---

## Development Commands

```bash
npm run dev           # Start API with hot reload (tsx watch)
npm run typecheck     # TypeScript check (tsc --noEmit)
npm run build         # Compile to dist/
npm start             # Run compiled production server (node dist/server.js)
npm run admin:promote # Promote ADMIN_EMAIL user to admin
```

---

## API Overview

| Prefix | Access | Purpose |
|---|---|---|
| `/api/health` | Public | Server health check |
| `/api/auth/*` | Public / Session | Better Auth endpoints (email/password, Google OAuth, `update-user`) |
| `/api/auth-config` | Public | Enabled auth providers (`email`, `google`) |
| `/api/me` | Authenticated | Current user profile & role |
| `/api/me/profile` | Authenticated | Private phone/bio read and allowlisted updates |
| `/api/products` | Public | Approved listing/details, featured creators and public creator profiles |
| `/api/reviews` | Public / Buyer | Product reviews, featured reviews, verified-purchase CRUD |
| `/api/ai/recommend` | Public | AI-assisted product recommendations |
| `/api/uploads` | Public (rate-limited) / Seller | Cloudinary public avatar & product thumbnail uploads |
| `/api/cart` | Buyer | Persistent cart (`GET`, `POST /items`, `DELETE /items/:productId`) |
| `/api/orders` | Buyer | Create order from cart, list/view orders, signed download URL |
| `/api/payments/stripe` | Buyer / Stripe | `POST /checkout`, `POST /confirm`, `POST /webhook` (raw body) |
| `/api/seller-applications` | Buyer | Apply to become a seller |
| `/api/seller/*` | Seller | Product uploads/CRUD, dashboard monthly sales, best sellers, earnings ledger, reviews |
| `/api/admin/*` | Admin | Product management across pending/approved/rejected/archived, seller applications, users, orders, payments, reviews, stats |

---

## Authentication & Payment Flow

1. **Authentication**: Better Auth issues HTTP-only session cookies (`credentials: "include"`). Blocked users are rejected on session creation and on every authenticated request via `authenticate.ts`.
2. **Order Creation**: `POST /api/orders` reads the buyer's approved `cartItem` documents, snapshots product metadata, calculates `totalCents` in integer cents on the server, and inserts a `pending` order.
3. **Stripe Checkout & Verification**: `POST /api/payments/stripe/checkout` creates a Stripe Checkout Session using the order's server-side `totalCents`. Payment is marked `paid` **only** after Stripe signature verification (`POST /api/payments/stripe/webhook`) or authoritative server-side session retrieval (`POST /api/payments/stripe/confirm`). Only then are ordered items cleared from `cartItem` and private downloads unlocked.

---

## Deployment

1. Provision MongoDB, Cloudinary, and Stripe (with a live/test webhook pointing to `{API_PUBLIC_URL}/api/payments/stripe/webhook` for `checkout.session.completed`).
2. Configure all required environment variables on your Node host. For production behind the frontend's `/api/*` rewrite, set `CLIENT_URL` and `BETTER_AUTH_URL` to the frontend origin. Keep `API_PUBLIC_URL` set to the backend origin for payment callbacks.
3. If using Google OAuth, register `{BETTER_AUTH_URL}/api/auth/callback/google` in Google Cloud Console.
4. Build and start:
   ```bash
   npm ci
   npm run build
   npm start
   ```
