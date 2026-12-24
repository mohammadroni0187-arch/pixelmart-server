import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDB } from "../../config/db.js";
import { authenticate } from "../../middleware/authenticate.js";
import { authorize } from "../../middleware/authorize.js";
import { clampLimit, clampPage, type ReviewDoc } from "../reviews/reviews.service.js";

/**
 * Seller review endpoints — mounted at `/api/seller/reviews`.
 *
 * Sellers READ reviews on their own products only. They can never edit or
 * delete a customer review; that is exclusively the author's (and an admin's)
 * right. Filtering by product and rating is supported for triage.
 */
const router = Router();

router.use(authenticate, authorize("seller"));

function toObjectId(value: unknown): ObjectId | null {
  if (value instanceof ObjectId) return value;
  if (typeof value === "string" && /^[a-fA-F0-9]{24}$/.test(value)) {
    if (ObjectId.isValid(value)) return new ObjectId(value);
  }
  return null;
}

// ---------------------------------------------------------------------------
// GET /api/seller/reviews — reviews across the seller's own products
//   ?productId=&rating=&page=&limit=
// ---------------------------------------------------------------------------
router.get("/", async (req, res, next) => {
  try {
    const user = res.locals.authUser;
    const db = getDB();

    const page = clampPage(req.query.page);
    const limit = clampLimit(req.query.limit);
    const skip = (page - 1) * limit;

    // Resolve this seller's product ids once, then scope every query by them
    // so a seller can never read another seller's reviews.
    const sellerProducts = await db
      .collection<{ _id: ObjectId }>("product")
      .find({ sellerId: user.id }, { projection: { _id: 1 } })
      .toArray();

    const productIds = sellerProducts.map((product) => product._id);

    const filter: Record<string, unknown> = {
      productId: { $in: productIds },
      $or: [{ removed: { $ne: true } }, { removed: { $exists: false } }],
    };

    const productIdFilter = toObjectId(req.query.productId);
    if (productIdFilter) {
      // Extra guard: only allow narrowing to one of THIS seller's products.
      if (!productIds.some((id) => id.equals(productIdFilter))) {
        return res.status(404).json({
          success: false,
          message: "Product not found",
        });
      }
      filter.productId = productIdFilter;
    }

    const rawRating = req.query.rating;
    if (rawRating !== undefined && rawRating !== "") {
      const rating = Number(rawRating);
      if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
        return res.status(400).json({
          success: false,
          message: "Rating filter must be a whole number between 1 and 5.",
        });
      }
      filter.rating = rating;
    }

    const [reviews, total] = await Promise.all([
      db
        .collection<ReviewDoc>("review")
        .find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .toArray(),
      db.collection<ReviewDoc>("review").countDocuments(filter),
    ]);

    const requestedIds = Array.from(
      new Set(reviews.map((review) => review.productId))
    );

    const products = await db
      .collection<{ _id: ObjectId; title: string; image?: string | null }>(
        "product"
      )
      .find(
        { _id: { $in: requestedIds } as never },
        { projection: { title: 1, image: 1 } }
      )
      .toArray();

    const detailsById = new Map(
      products.map((product) => [
        String(product._id),
        { title: product.title, image: product.image ?? null },
      ])
    );

    // Rating distribution across the seller's products (for filter chips).
    const distribution = await db
      .collection<ReviewDoc>("review")
      .aggregate<{ _id: number; count: number }>([
        {
          $match: {
            productId: { $in: productIds },
            ...(Array.isArray(filter.$or) ? { $or: filter.$or } : {}),
          },
        },
        { $group: { _id: "$rating", count: { $sum: 1 } } },
        { $sort: { _id: -1 } },
      ])
      .toArray();

    return res.json({
      success: true,
      pagination: { total, page, limit, pageSize: limit, totalPages: Math.ceil(total / limit) },
      ratingDistribution: distribution.map((row) => ({
        rating: row._id,
        count: row.count,
      })),
      reviews: reviews.map((review) => ({
        _id: String(review._id),
        productId: String(review.productId),
        userName: review.userName,
        userImage: review.userImage ?? null,
        rating: review.rating,
        comment: review.comment,
        createdAt: review.createdAt,
        updatedAt: review.updatedAt,
        product: detailsById.get(String(review.productId)) ?? null,
      })),
    });
  } catch (error) {
    next(error);
  }
});

export default router;
