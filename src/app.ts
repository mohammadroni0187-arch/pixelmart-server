
import express from "express";
import cors from "cors";
import helmet from "helmet";
import { toNodeHandler } from "better-auth/node";
import { auth } from "./config/auth.js";
import { authenticate } from "./middleware/authenticate.js";
import { authorize } from "./middleware/authorize.js";
import sellerApplicationRoutes from "./modules/seller-applications/seller-applications.routes.js";
import adminSellerApplicationRoutes from "./modules/admin/seller-applications.routes.js";
import sellerUploadRoutes from "./modules/seller/uploads.routes.js";
import sellerProductRoutes from "./modules/seller/products.routes.js";
import adminProductRoutes from "./modules/admin/products.routes.js";
import publicProductRoutes from "./modules/products/products.routes.js";
import cartRoutes from "./modules/cart/cart.routes.js";
import orderRoutes from "./modules/orders/orders.routes.js";
import paymentRoutes from "./modules/payments/payments.routes.js";
import stripePaymentRoutes from "./modules/payments/stripe.routes.js";




const app = express();

app.use(helmet());

app.use(
  cors({
    origin: "http://localhost:3000",
    credentials: true,
  })
);

// Stripe webhooks require the raw request body for signature verification.
// Mounted BEFORE express.json() so the payload is never parsed or re-encoded;
// body-parser skips this request afterwards because the stream is consumed.
app.use(
  "/api/payments/stripe/webhook",
  express.raw({ type: "application/json" })
);

// Better Auth must come before express.json()
app.all("/api/auth/*splat", toNodeHandler(auth));

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use("/api/seller-applications", sellerApplicationRoutes);
app.use("/api/seller/uploads", sellerUploadRoutes);
app.use("/api/seller/products", sellerProductRoutes);
app.use("/api/admin/products", adminProductRoutes);
app.use("/api/products", publicProductRoutes);
app.use("/api/cart", cartRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/payments/stripe", stripePaymentRoutes);
app.use("/api/payments/sslcommerz", paymentRoutes);



app.use(
  "/api/admin/seller-applications",
  adminSellerApplicationRoutes
);

app.get("/api/health", (_req, res) => {
  res.status(200).json({
    success: true,
    message: "PixelMart API is running",
  });
});

app.get("/api/me", authenticate, (req, res) => {
  const user = res.locals.authUser;

  res.status(200).json({
    success: true,
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      isBlocked: user.isBlocked,
    },
  });
});

app.get("/api/admin/test",authenticate, authorize("admin"),(_req, res) => {
    res.json({
      success: true,
      message: "Admin access granted",
    });
  }
);

export default app;
