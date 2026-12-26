# PixelMart Server

Backend REST API for **PixelMart**, a multi-vendor digital product marketplace built with **Express 5**, **TypeScript**, **MongoDB**, **Better Auth**, **Cloudinary**, and **Stripe**.

The server handles authentication, role-based authorization, product management, seller applications, shopping carts, orders, payments, digital downloads, reviews, AI recommendations, and administrative operations.

---

## Live Links

| Service | URL |
|---|---|
| Backend API | https://pixelmart-server-rho.vercel.app |
| Frontend | https://pixelmart-client-iota.vercel.app |

---

## Features

### Authentication & Authorization
- Better Auth email/password authentication.
- Google OAuth authentication.
- Buyer, Seller, and Admin roles.
- Session-based authentication.
- Protected API endpoints.
- Role-based authorization middleware.
- Blocked-user access protection and session revocation.

### Public Product Catalog
- Approved product listing and details.
- Server-side search.
- Category and price filtering.
- Minimum rating filtering.
- File type filtering.
- On-sale product filtering.
- Server-side sorting and pagination.
- Public seller and creator information.

### Seller Management
- Seller application submission.
- Admin approval and rejection workflow.
- Product creation, editing, and management.
- Private digital product file uploads using Cloudinary.
- Public product thumbnail uploads.
- Product moderation status.
- Sales and earnings tracking.
- 10% platform commission and 90% seller revenue.
- Monthly sales analytics and best-selling products.

### Buyer Cart, Orders & Downloads
- Persistent MongoDB shopping cart.
- Server-side order creation.
- Immutable order snapshots.
- Integer-cents price calculations.
- Stripe Checkout integration.
- Payment confirmation and webhook verification.
- Secure, short-lived signed download URLs.
- Digital downloads available only after successful payment.

### Reviews
- Verified-purchase reviews.
- Create, edit, and delete review operations.
- Seller review access.
- Admin review moderation.
- Soft removal and restoration of reviews.

### Admin Management & Analytics
- Platform statistics and analytics.
- User and role management.
- Block and unblock users.
- Seller application management.
- Product approval and moderation.
- Order and payment records.
- Review moderation.
- MongoDB aggregation-based statistics.

### AI Recommendations
- Google Gemini integration.
- Server-side AI recommendation endpoint.
- Recommendations restricted to real approved products in MongoDB.
- API key remains private on the backend.

---

## Technology Stack

| Technology | Purpose |
|---|---|
| Node.js | JavaScript runtime |
| Express 5 | Backend REST API |
| TypeScript | Type safety |
| MongoDB | Database |
| Better Auth | Authentication |
| Cloudinary | Digital file and image storage |
| Multer | File upload handling |
| Stripe | Payment processing |
| Helmet | HTTP security headers |
| CORS | Cross-origin request configuration |
| dotenv | Environment variable management |
| Google Gemini | AI recommendations |
| Vercel | Backend deployment |

---

## npm Packages

### Runtime Dependencies

| Package | Purpose |
|---|---|
| `express` | REST API framework |
| `mongodb` | MongoDB database driver |
| `better-auth` | Authentication |
| `@better-auth/mongo-adapter` | MongoDB authentication adapter |
| `stripe` | Payment processing |
| `cloudinary` | File and image storage |
| `multer` | Multipart file uploads |
| `cors` | Cross-origin resource sharing |
| `helmet` | HTTP security headers |
| `dotenv` | Environment configuration |

### Development Dependencies

- `typescript`
- `tsx`
- `@types/express`
- `@types/cors`
- `@types/multer`
- `@types/node`

---

## Project Structure

```text
pixelmart-server/
├── src/
│   ├── app.ts
│   ├── server.ts
│   │
│   ├── config/
│   │   ├── auth.ts
│   │   ├── cloudinary.ts
│   │   ├── db.ts
│   │   ├── indexes.ts
│   │   ├── origins.ts
│   │   ├── sslcommerz.ts
│   │   └── stripe.ts
│   │
│   ├── lib/
│   │   └── image.ts
│   │
│   ├── middleware/
│   │   ├── authenticate.ts
│   │   ├── authorize.ts
│   │   └── upload.ts
│   │
│   ├── modules/
│   │   ├── admin/
│   │   ├── ai/
│   │   ├── buyer/
│   │   ├── cart/
│   │   ├── meta/
│   │   ├── orders/
│   │   ├── payments/
│   │   ├── products/
│   │   ├── reviews/
│   │   ├── seller/
│   │   ├── seller-applications/
│   │   └── uploads/
│   │
│   └── scripts/
│       ├── promote-admin.ts
│       └── test-cloudinary.ts
│
├── .env.example
├── package.json
├── tsconfig.json
└── README.md
```

---

## Installation

Clone the backend repository:

```bash
git clone https://github.com/mohammadroni0187-arch/pixelmart-server.git
```

Navigate to the project directory:

```bash
cd pixelmart-server
```

Install dependencies:

```bash
npm install
```

Create the environment file:

```bash
cp .env.example .env
```

Configure the required environment variables in `.env`.

**Never commit `.env` or expose private credentials.**

---

## Environment Variables

| Variable | Required | Description |
|---|---|---|
| `PORT` | Yes | HTTP server port (default: `5000`) |
| `MONGODB_URI` | Yes | MongoDB connection string |
| `DATABASE_NAME` | Yes | MongoDB database name |
| `BETTER_AUTH_SECRET` | Yes | Better Auth session signing secret |
| `BETTER_AUTH_URL` | Yes | Frontend origin used by Better Auth in production |
| `CLIENT_URL` | Yes | Frontend origin for CORS and redirects |
| `CLIENT_ORIGINS` | No | Additional allowed frontend origins |
| `API_PUBLIC_URL` | No | Public backend URL for payment callbacks |
| `CLOUDINARY_CLOUD_NAME` | Yes | Cloudinary cloud name |
| `CLOUDINARY_API_KEY` | Yes | Cloudinary API key |
| `CLOUDINARY_API_SECRET` | Yes | Cloudinary API secret |
| `STRIPE_SECRET_KEY` | Yes for payments | Stripe secret key |
| `STRIPE_WEBHOOK_SECRET` | Yes for webhooks | Stripe webhook signing secret |
| `GOOGLE_CLIENT_ID` | No | Google OAuth client ID |
| `GOOGLE_CLIENT_SECRET` | No | Google OAuth client secret |
| `GEMINI_API_KEY` | No | Google Gemini API key |
| `SSLCOMMERZ_STORE_ID` | No | Optional SSLCommerz sandbox store ID |
| `SSLCOMMERZ_STORE_PASSWD` | No | Optional SSLCommerz sandbox password |
| `SSLCOMMERZ_IS_LIVE` | No | SSLCommerz live/sandbox setting |
| `ADMIN_EMAIL` | No | Email used by the admin promotion script |

### Production Configuration

For the deployed application:

- `CLIENT_URL` should point to the frontend origin.
- `BETTER_AUTH_URL` should point to the frontend origin because authentication requests use the frontend's same-origin API rewrite.
- `API_PUBLIC_URL` should point to the backend origin.
- Keep MongoDB, Stripe, Cloudinary, Google OAuth, and Gemini credentials private.

---

## Development Commands

| Command | Description |
|---|---|
| `npm run dev` | Start API with hot reload |
| `npm run typecheck` | Run TypeScript checks |
| `npm run build` | Compile TypeScript into `dist/` |
| `npm start` | Start the compiled production server |
| `npm run admin:promote` | Promote the configured admin user |

Start the development server:

```bash
npm run dev
```

The local backend API runs at:

```text
http://localhost:5000
```

---

## API Overview

| API Prefix | Access | Purpose |
|---|---|---|
| `/api/health` | Public | Server health check |
| `/api/auth/*` | Public / Session | Better Auth authentication |
| `/api/auth-config` | Public | Available authentication providers |
| `/api/me` | Authenticated | Current user profile and role |
| `/api/me/profile` | Authenticated | Private profile information |
| `/api/products` | Public | Approved products and creator profiles |
| `/api/reviews` | Public / Buyer | Product reviews and verified-purchase operations |
| `/api/ai/recommend` | Public | AI-powered product recommendations |
| `/api/uploads` | Public / Seller | Avatar and thumbnail uploads |
| `/api/cart` | Buyer | Persistent shopping cart |
| `/api/orders` | Buyer | Order creation, history, and downloads |
| `/api/payments/stripe` | Buyer / Stripe | Checkout, confirmation, and webhook |
| `/api/seller-applications` | Buyer | Seller application submission |
| `/api/seller/*` | Seller | Seller products, uploads, sales, earnings, and reviews |
| `/api/admin/*` | Admin | Platform administration and analytics |

---

## Authentication & Payment Flow

### Authentication

1. Users register and log in through Better Auth.
2. Better Auth manages secure