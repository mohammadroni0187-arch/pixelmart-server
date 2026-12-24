import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDB } from "../../config/db.js";
import { authenticate } from "../../middleware/authenticate.js";
import { authorize } from "../../middleware/authorize.js";
import { clampLimit, clampPage, recomputeProductRating, type ReviewDoc } from "../reviews/reviews.service.js";

/**
 * Admin review moderation — mounted at `/api/admin/reviews`.
 *
 * Admins can list every review (including moderated ones) and remove a review
 * that violates platform rules. Removal requires a moderation reason, which is
 * stored on the document so the action is auditable; the review is soft-deleted
 * so product aggregates can be recomputed and the row retained for auditing.
 */
const router = Router();

router.use(authenticate, authorize("admin"));

function toObjectId(value: unknown): ObjectId | null {
  if (value instanceof ObjectId) return value;
  if (typeof value === "string" && /^[a-fA-F0-9]{24}$/.test(value)) {
    if (ObjectId.isValid(value)) return new ObjectId(value);
  }
  return null;
}

// ---------------------------------------------------------------------------
// GET /api/admin/reviews — every review with product info
//   ?search=&rating=&productId=&page=&limit=
// ---------------------------------------------------------------------------
router.get("/", async (req, res, next) => {
  try {
    const db = getDB();
    const page = clampPage(req.query.page);
    const limit = clampLimit(req.query.limit);
    const skip = (page - 1) * limit;

    const filter: Record<string, unknown> = {};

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

    const productId = toObjectId(req.query.productId);
    if (productId) filter.productId = productId;

    const search =
      typeof req.query.search === "string" ? req.query.search.trim() : "";
    if (search) {
      // Author name or comment text — escaped so the regex is literal.
      const safe = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      filter.$or = [
        { userName: { $regex: safe, $options: "i" } },
        { comment: { $regex: safe, $options: "i" } },
      ];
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

    const productIds = Array.from(
      new Set(reviews.map((review) => review.productId))
    );

    const products = await db
      .collection<{
        _id: ObjectId;
        title: string;
        sellerId: string;
        image?: string | null;
      }>("product")
      .find(
        { _id: { $in: productIds } as never },
        { projection: { title: 1, sellerId: 1, image: 1 } }
      )
      .toArray();

    const detailsById = new Map(
      products.map((product) => [
        String(product._id),
        { title: product.title, sellerId: product.sellerId, image: product.image ?? null },
      ])
    );

    return res.json({
      success: true,
      pagination: { total, page, limit, pageSize: limit, totalPages: Math.ceil(total / limit) },
      reviews: reviews.map((review) => ({
        _id: String(review._id),
        productId: String(review.productId),
        userId: review.userId,
        userName: review.userName,
        userImage: review.userImage ?? null,
        rating: review.rating,
        comment: review.comment,
        removed: review.removed === true,
        removedReason: review.removedReason ?? null,
        createdAt: review.createdAt,
        updatedAt: review.updatedAt,
        product: detailsById.get(String(review.productId)) ?? null,
      })),
    });
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// PATCH /api/admin/reviews/:id/remove — moderate a review (requires a reason)
// ---------------------------------------------------------------------------
router.patch("/:id/remove", async (req, res, next) => {
  try {
    const admin = res.locals.authUser;
    const reviewId = toObjectId(req.params.id);

    if (!reviewId) {
      return res.status(404).json({ success: false, message: "Review not found" });
    }

    const reason = req.body?.reason;
    if (
      typeof reason !== "string" ||
      reason.trim().length < 5 ||
      reason.trim().length > 500
    ) {
      return res.status(400).json({
        success: false,
        message: "Moderation reason must be 5 to 500 characters",
      });
    }

    const db = getDB();

    const review = await db
      .collection<ReviewDoc>("review")
      .findOne({ _id: reviewId });

    if (!review) {
      return res.status(404).json({ success: false, message: "Review not found" });
    }

    if (review.removed) {
      return res.status(409).json({
        success: false,
        message: "This review has already been removed",
      });
    }

    await db.collection<ReviewDoc>("review").updateOne(
      { _id: reviewId },
      {
        $set: {
          removed: true,
          removedReason: reason.trim(),
          removedBy: admin.id,
          updatedAt: new Date(),
        },
      }
    );

    // Recompute the product's aggregate so the removal is reflected at once.
    const productRating = await recomputeProductRating(review.productId);

    return res.json({
      success: true,
      message: "Review removed successfully",
      productRating,
    });
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// PATCH /api/admin/reviews/:id/restore — undo a moderation action
// ---------------------------------------------------------------------------
router.patch("/:id/restore", async (req, res, next) => {
  try {
    const reviewId = toObjectId(req.params.id);

    if (!reviewId) {
      return res.status(404).json({ success: false, message: "Review not found" });
    }

    const db = getDB();

    const review = await db
      .collection<ReviewDoc>("review")
      .findOne({ _id: reviewId });

    if (!review) {
      return res.status(404).json({ success: false, message: "Review not found" });
    }

    await db.collection<ReviewDoc>("review").updateOne(
      { _id: reviewId },
      {
        $set: { removed: false, updatedAt: new Date() },
        $unset: { removedReason: "", removedBy: "" },
      }
    );

    const productRating = await recomputeProductRating(review.productId);

    return res.json({
      success: true,
      message: "Review restored successfully",
      productRating,
    });
  } catch (error) {
    next(error);
  }
});

export default router;
