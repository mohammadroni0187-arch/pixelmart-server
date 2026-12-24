import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDB } from "../../config/db.js";
import { authenticate } from "../../middleware/authenticate.js";
import { authorize } from "../../middleware/authorize.js";
import type { OrderDoc } from "../orders/orders.service.js";

/**
 * Buyer dashboard — mounted at `/api/buyer`.
 *
 * Statistics are produced by MongoDB aggregation pipelines over the caller's
 * OWN documents only; the buyer id always comes from the verified session.
 * Every response is scoped by `buyerId`/`userId`, so one buyer can never read
 * another buyer's orders, spend or reviews.
 */
const router = Router();

router.use(authenticate, authorize("buyer"));

function clampPage(raw: unknown, fallback = 1): number {
  const value = typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isFinite(value) || value < 1) return fallback;
  return Math.floor(value);
}

function clampLimit(raw: unknown, fallback = 10): number {
  const value = typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isFinite(value) || value < 1) return fallback;
  return Math.min(50, Math.floor(value));
}

function toObjectId(value: unknown): ObjectId | null {
  if (value instanceof ObjectId) return value;
  if (typeof value === "string" && /^[a-fA-F0-9]{24}$/.test(value)) {
    if (ObjectId.isValid(value)) return new ObjectId(value);
  }
  return null;
}

// ---------------------------------------------------------------------------
// GET /api/buyer/dashboard — overview statistics for /buyer
// ---------------------------------------------------------------------------
router.get("/dashboard", async (req, res, next) => {
  try {
    const user = res.locals.authUser;
    const db = getDB();

    const [orderStats, reviewStats, recentOrders, cartCount] = await Promise.all(
      [
        // Aggregate THIS buyer's orders: counts, spend, distinct products.
        db
          .collection<OrderDoc>("order")
          .aggregate<{
            _id: null;
            totalOrders: number;
            paidOrders: number;
            spentCents: number;
            distinctProducts: number;
          }>([
            { $match: { buyerId: user.id } },
            {
              $group: {
                _id: null,
                totalOrders: { $sum: 1 },
                paidOrders: {
                  $sum: { $cond: [{ $eq: ["$paymentStatus", "paid"] }, 1, 0] },
                },
                spentCents: {
                  $sum: {
                    $cond: [
                      { $eq: ["$paymentStatus", "paid"] },
                      "$totalCents",
                      0,
                    ],
                  },
                },
                // Count purchased line items across paid orders.
                distinctProducts: {
                  $sum: {
                    $cond: [
                      { $eq: ["$paymentStatus", "paid"] },
                      { $size: { $ifNull: ["$items", []] } },
                      0,
                    ],
                  },
                },
              },
            },
          ])
          .toArray(),

        // This buyer's reviews.
        db
          .collection("review")
          .aggregate<{ _id: null; total: number; averageRating: number }>([
            { $match: { userId: user.id } },
            {
              $group: {
                _id: null,
                total: { $sum: 1 },
                averageRating: { $avg: "$rating" },
              },
            },
          ])
          .toArray(),

        // Recent purchases for the "recent activity" list.
        db
          .collection<OrderDoc>("order")
          .find(
            { buyerId: user.id },
            {
              projection: {
                tranId: 1,
                items: 1,
                totalAmount: 1,
                currency: 1,
                orderStatus: 1,
                paymentStatus: 1,
                createdAt: 1,
              },
            }
          )
          .sort({ createdAt: -1, _id: -1 })
          .limit(5)
          .toArray(),

        db.collection("cartItem").countDocuments({ userId: user.id }),
      ]
    );

    const stats = orderStats[0] ?? {
      totalOrders: 0,
      paidOrders: 0,
      spentCents: 0,
      distinctProducts: 0,
    };

    const reviewRow = reviewStats[0] ?? { total: 0, averageRating: 0 };

    return res.json({
      success: true,
      overview: {
        totalPurchases: stats.paidOrders,
        totalOrders: stats.totalOrders,
        totalSpentCents: stats.spentCents,
        totalSpent: Math.round(stats.spentCents) / 100,
        downloadableProducts: stats.distinctProducts,
        totalReviews: reviewRow.total,
        averageRatingGiven:
          Math.round((reviewRow.averageRating ?? 0) * 10) / 10,
        cartItems: cartCount,
        currency: "USD",
      },
      recentPurchases: recentOrders.map((order) => ({
        _id: String(order._id),
        tranId: order.tranId,
        totalAmount: order.totalAmount,
        currency: order.currency,
        orderStatus: order.orderStatus,
        paymentStatus: order.paymentStatus,
        itemCount: Array.isArray(order.items) ? order.items.length : 0,
        titles: (Array.isArray(order.items) ? order.items : [])
          .slice(0, 3)
          .map((item) => item.title),
        createdAt: order.createdAt,
      })),
    });
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// GET /api/buyer/purchases — paginated order history (alias of /api/orders)
//   ?page=&limit=&status=
// ---------------------------------------------------------------------------
router.get("/purchases", async (req, res, next) => {
  try {
    const user = res.locals.authUser;
    const page = clampPage(req.query.page);
    const limit = clampLimit(req.query.limit);
    const skip = (page - 1) * limit;

    const filter: Record<string, unknown> = { buyerId: user.id };

    const status = typeof req.query.status === "string" ? req.query.status : "";
    if (status) {
      if (!["pending", "paid", "failed", "cancelled"].includes(status)) {
        return res.status(400).json({
          success: false,
          message: "Invalid status filter.",
        });
      }
      filter.orderStatus = status;
    }

    const db = getDB();

    const [orders, total] = await Promise.all([
      db
        .collection<OrderDoc>("order")
        .find(filter, {
          projection: {
            tranId: 1,
            items: 1,
            totalAmount: 1,
            totalCents: 1,
            currency: 1,
            orderStatus: 1,
            paymentStatus: 1,
            paymentProvider: 1,
            createdAt: 1,
          },
        })
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .toArray(),
      db.collection<OrderDoc>("order").countDocuments(filter),
    ]);

    return res.json({
      success: true,
      pagination: { total, page, limit, pageSize: limit, totalPages: Math.ceil(total / limit) },
      purchases: orders.map((order) => ({
        _id: String(order._id),
        orderId: String(order._id),
        tranId: order.tranId,
        purchaseDate: order.createdAt,
        products: (Array.isArray(order.items) ? order.items : []).map((item) => ({
          productId: String(item.productId),
          title: item.title,
          category: item.category,
          price: item.price,
          image: item.image ?? null,
        })),
        totalAmount: order.totalAmount,
        currency: order.currency,
        paymentStatus: order.paymentStatus,
        orderStatus: order.orderStatus,
        paymentProvider: order.paymentProvider ?? null,
      })),
    });
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// GET /api/buyer/downloads — download history for the buyer's own account
//   ?page=&limit=
//
// One row per successful secure-download issuance (recorded by
// GET /api/orders/:id/items/:productId/download), scoped to the session's
// user so a buyer can only ever read their own history.
// ---------------------------------------------------------------------------
router.get("/downloads", async (req, res, next) => {
  try {
    const user = res.locals.authUser;
    const page = clampPage(req.query.page);
    const limit = clampLimit(req.query.limit);
    const skip = (page - 1) * limit;

    const db = getDB();
    const filter = { userId: user.id };

    const [rows, total] = await Promise.all([
      db
        .collection<{
          userId: string;
          orderId: ObjectId;
          productId: ObjectId;
          title: string;
          category: string;
          fileName?: string | null;
          downloadedAt: Date;
        }>("downloadEvent")
        .find(filter, {
          projection: {
            orderId: 1,
            productId: 1,
            title: 1,
            category: 1,
            fileName: 1,
            downloadedAt: 1,
          },
        })
        .sort({ downloadedAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .toArray(),
      db.collection("downloadEvent").countDocuments(filter),
    ]);

    return res.json({
      success: true,
      pagination: { total, page, limit, pageSize: limit, totalPages: Math.ceil(total / limit) },
      downloads: rows.map((row) => ({
        _id: String(row._id ?? `${row.orderId}:${row.productId}`),
        orderId: String(row.orderId),
        productId: String(row.productId),
        title: row.title,
        category: row.category,
        fileName: row.fileName ?? null,
        downloadedAt: row.downloadedAt,
      })),
    });
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// GET /api/buyer/reviews — the buyer's own reviews with product context
//   ?page=&limit=
// ---------------------------------------------------------------------------
router.get("/reviews", async (req, res, next) => {
  try {
    const user = res.locals.authUser;
    const page = clampPage(req.query.page);
    const limit = clampLimit(req.query.limit);
    const skip = (page - 1) * limit;

    const db = getDB();
    const filter = { userId: user.id };

    const [reviews, total] = await Promise.all([
      db
        .collection("review")
        .find(filter, {
          projection: {
            productId: 1,
            rating: 1,
            comment: 1,
            createdAt: 1,
            updatedAt: 1,
          },
        })
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .toArray(),
      db.collection("review").countDocuments(filter),
    ]);

    const productIds = Array.from(
      new Set(
        reviews
          .map((review) => toObjectId(review.productId))
          .filter((id): id is ObjectId => id !== null)
      )
    );

    const products = await db
      .collection<{
        _id: ObjectId;
        title: string;
        category: string;
        image?: string | null;
        averageRating?: number;
        reviewCount?: number;
      }>("product")
      .find(
        { _id: { $in: productIds } as never },
        { projection: { title: 1, category: 1, image: 1, averageRating: 1, reviewCount: 1 } }
      )
      .toArray();

    const productById = new Map(
      products.map((product) => [
        String(product._id),
        {
          title: product.title,
          category: product.category,
          image: product.image ?? null,
          averageRating: product.averageRating ?? 0,
          reviewCount: product.reviewCount ?? 0,
        },
      ])
    );

    return res.json({
      success: true,
      pagination: { total, page, limit, pageSize: limit, totalPages: Math.ceil(total / limit) },
      reviews: reviews.map((review) => ({
        _id: String(review._id),
        productId: String(review.productId),
        rating: review.rating,
        comment: review.comment,
        createdAt: review.createdAt,
        updatedAt: review.updatedAt,
        product: productById.get(String(review.productId)) ?? null,
      })),
    });
  } catch (error) {
    next(error);
  }
});

export default router;
