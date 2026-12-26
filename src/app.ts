
import express from "express";
import type { NextFunction, Request, Response } from "express";
import cors from "cors";
import helmet from "helmet";
import multer from "multer";
import { ObjectId } from "mongodb";
import { toNodeHandler } from "better-auth/node";
import { auth } from "./config/auth.js";
import { ensureDb, getDB } from "./config/db.js";
import { authenticate } from "./middleware/authenticate.js";
import { authorize } from "./middleware/authorize.js";
import { isAllowedOrigin } from "./config/origins.js";
import sellerApplicationRoutes from "./modules/seller-applications/seller-applications.routes.js";
import adminSellerApplicationRoutes from "./modules/admin/seller-applications.routes.js";
import sellerUploadRoutes from "./modules/seller/uploads.routes.js";
import imageUploadRoutes from "./modules/uploads/image-uploads.routes.js";
import sellerProductRoutes from "./modules/seller/products.routes.js";
import sellerDashboardRoutes from "./modules/seller/dashboard.routes.js";
import adminProductRoutes from "./modules/admin/products.routes.js";
import publicProductRoutes from "./modules/products/products.routes.js";
import cartRoutes from "./modules/cart/cart.routes.js";
import orderRoutes from "./modules/orders/orders.routes.js";
import paymentRoutes from "./modules/payments/payments.routes.js";
import stripePaymentRoutes from "./modules/payments/stripe.routes.js";
import reviewRoutes from "./modules/reviews/reviews.routes.js";
import sellerReviewRoutes from "./modules/seller/reviews.routes.js";
import adminReviewRoutes from "./modules/admin/reviews.routes.js";
import adminUserRoutes from "./modules/admin/users.routes.js";
import adminOrderRoutes from "./modules/admin/orders.routes.js";
import adminPaymentRoutes from "./modules/admin/payments.routes.js";
import adminStatsRoutes from "./modules/admin/stats.routes.js";
import buyerRoutes from "./modules/buyer/buyer.routes.js";
import aiRoutes from "./modules/ai/ai.routes.js";
import authConfigRoutes from "./modules/meta/config.routes.js";




const app = express();

app.use(helmet());

// Origins come from CLIENT_URL / CLIENT_ORIGINS so a deployed frontend can talk
// to this API. `credentials: true` is required for Better Auth cookies.
app.use(
  cors({
    origin(origin, callback) {
      callback(null, isAllowedOrigin(origin));
    },
    credentials: true,
  })
);

// Every API request shares one healthy MongoDB connection. In production the
// entrypoint is this file (never `server.ts`), so the connection is
// established here: `ensureDb()` also repairs a closed topology, which would
// otherwise fail every request in this container until it is recycled. When
// the database is genuinely unreachable the request fails fast with a 503
// instead of a generic 500.
app.use("/api", (_req, res, next) => {
  ensureDb().then(
    () => next(),
    () =>
      res.status(503).json({
        success: false,
        message: "Database unavailable. Please try again.",
      })
  );
});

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
app.use("/api/auth-config", authConfigRoutes);
app.use("/api/seller-applications", sellerApplicationRoutes);
app.use("/api/uploads", imageUploadRoutes);
app.use("/api/seller/uploads", sellerUploadRoutes);
app.use("/api/seller/products", sellerProductRoutes);
app.use("/api/seller", sellerDashboardRoutes);
app.use("/api/admin/products", adminProductRoutes);
app.use("/api/products", publicProductRoutes);
app.use("/api/cart", cartRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/reviews", reviewRoutes);
app.use("/api/seller/reviews", sellerReviewRoutes);
app.use("/api/buyer", buyerRoutes);
app.use("/api/admin/users", adminUserRoutes);
app.use("/api/admin/orders", adminOrderRoutes);
app.use("/api/admin/payments", adminPaymentRoutes);
app.use("/api/admin/stats", adminStatsRoutes);
app.use("/api/admin/reviews", adminReviewRoutes);
app.use("/api/ai", aiRoutes);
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
      image: user.image ?? null,
      role: user.role,
      isBlocked: user.isBlocked,
    },
  });
});

app.get("/api/me/profile", authenticate, async (_req, res, next) => {
  try {
    const user = res.locals.authUser;
    const filter = ObjectId.isValid(user.id)
      ? { _id: { $in: [user.id, new ObjectId(user.id)] } }
      : { _id: user.id };
    const profile = await getDB()
      .collection<{ phone?: string; bio?: string }>("user")
      .findOne(filter, { projection: { phone: 1, bio: 1 } });

    if (!profile) {
      return res.status(404).json({ success: false, message: "Profile not found" });
    }
    return res.json({
      success: true,
      profile: { phone: profile.phone ?? "", bio: profile.bio ?? "" },
    });
  } catch (error) {
    next(error);
  }
});

app.patch("/api/me/profile", authenticate, async (req, res, next) => {
  try {
    const body: unknown = req.body;
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return res.status(400).json({ success: false, message: "Invalid profile details" });
    }

    const updates = body as Record<string, unknown>;
    const keys = Object.keys(updates);
    if (keys.length === 0 || keys.some((key) => key !== "phone" && key !== "bio")) {
      return res.status(400).json({
        success: false,
        message: "Only phone and bio can be updated here.",
      });
    }

    const setFields: Record<string, string | Date> = { updatedAt: new Date() };
    const unsetFields: Record<string, ""> = {};
    if ("phone" in updates) {
      if (typeof updates.phone !== "string" || updates.phone.trim().length > 30) {
        return res.status(400).json({ success: false, message: "Phone must be 30 characters or fewer." });
      }
      const phone = updates.phone.trim();
      if (phone && (!/^\+?[0-9().\-\s]{7,30}$/.test(phone) || phone.replace(/\D/g, "").length < 7)) {
        return res.status(400).json({ success: false, message: "Enter a valid phone number." });
      }
      if (phone) setFields.phone = phone;
      else unsetFields.phone = "";
    }
    if ("bio" in updates) {
      if (typeof updates.bio !== "string" || updates.bio.trim().length > 500) {
        return res.status(400).json({ success: false, message: "Bio must be 500 characters or fewer." });
      }
      const bio = updates.bio.trim();
      if (bio) setFields.bio = bio;
      else unsetFields.bio = "";
    }

    const user = res.locals.authUser;
    const filter = ObjectId.isValid(user.id)
      ? { _id: { $in: [user.id, new ObjectId(user.id)] } }
      : { _id: user.id };
    const updateResult = await getDB().collection("user").updateOne(filter, {
      $set: setFields,
      ...(Object.keys(unsetFields).length > 0 ? { $unset: unsetFields } : {}),
    });
    if (updateResult.matchedCount !== 1) {
      return res.status(404).json({ success: false, message: "Profile not found" });
    }

    return res.json({
      success: true,
      message: "Profile updated successfully",
      profile: {
        phone: typeof updates.phone === "string" ? updates.phone.trim() : undefined,
        bio: typeof updates.bio === "string" ? updates.bio.trim() : undefined,
      },
    });
  } catch (error) {
    next(error);
  }
});

app.get("/api/admin/test",authenticate, authorize("admin"),(_req, res) => {
    res.json({
      success: true,
      message: "Admin access granted",
    });
  }
);

// Central JSON error handler. Keeps upload validation errors (Multer) and
// unexpected failures in the same `{ success, message }` shape as every other
// API response, without leaking stack traces or file-system details.
app.use(
  (error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof multer.MulterError) {
      const message =
        error.code === "LIMIT_FILE_SIZE"
          ? error.field === "image"
            ? "Image is too large. Maximum allowed size is 5 MB."
            : "File is too large. Maximum allowed size is 50 MB."
          : error.code === "LIMIT_FILE_COUNT"
            ? "Only one file can be uploaded at a time."
            : "File upload failed. Please check the file and try again.";
      return res.status(400).json({ success: false, message });
    }

    if (
      error instanceof Error &&
      error.message.startsWith("Unsupported file type")
    ) {
      return res.status(400).json({ success: false, message: error.message });
    }

    const status =
      typeof (error as { status?: unknown } | null)?.status === "number"
        ? (error as { status: number }).status
        : 500;

    if (status >= 400 && status < 500) {
      return res.status(status).json({
        success: false,
        message: "Invalid request",
      });
    }

    console.error(
      "[server] unhandled error:",
      error instanceof Error ? error.message : "unknown error"
    );
    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
);

export default app;
