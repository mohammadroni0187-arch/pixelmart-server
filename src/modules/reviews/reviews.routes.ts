import { ObjectId } from "mongodb";
import { Router } from "express";
import { getDB } from "../../config/db.js";
import { authenticate } from "../../middleware/authenticate.js";
import { authorize } from "../../middleware/authorize.js";
import {
  assertCanCreateReview,
  clampLimit,
  clampPage,
  DuplicateReviewError,
  hasPaidPurchase,
  NotAPurchaserError,
  OwnProductError,
  parseComment,
  parseRating,
  recomputeProductRating,
  ReviewForbiddenError,
  ReviewNotFoundError,
  serializeReview,
  toObjectId,
  type ReviewDoc,
} from "./reviews.service.js";

/**
 * Buyer-facing review endpoints.
 *
 * Mounted at `/api/reviews`. Every route requires a real session; the buyer
 * identity always comes from the verified session, never from the body.
 */
const router = Router();

function fail(res: import("express").Response, message: string, status = 400) {
  return res.status(status).json({ success: false, message });
}

// ---------------------------------------------------------------------------
// GET /api/reviews/featured — public "what customers are saying" strip
//
// Unauthenticated and read-only: returns the most recent, non-moderated
// reviews together with the product they belong to, so the home page can show
// real customer feedback without N requests from the browser. Moderated
// (`removed`) reviews are excluded, and only approved products are surfaced.
// ---------------------------------------------------------------------------
router.get("/featured", async (req, res, next) => {
  try {
    const limit = Math.min(12, clampLimit(req.query.limit, 6));

    const db = getDB();

    const reviews = await db
      .collection<ReviewDoc>("review")
      .aggregate<{
        _id: ObjectId;
        productId: ObjectId;
        userName: string;
        userImage: string | null;
        rating: number;
        comment: string;
        createdAt: Date;
        updatedAt: Date;
        product: {
          _id: ObjectId;
          title: string;
          category: string;
          image: string | null;
        } | null;
      }>([
        {
          $match: {
            $or: [{ removed: { $ne: true } }, { removed: { $exists: false } }],
          },
        },
        { $sort: { createdAt: -1, _id: -1 } },
        { $limit: limit * 4 },
        // Inner-join to approved products only: a review of a delisted
        // product must not appear on the marketing surface.
        {
          $lookup: {
            from: "product",
            localField: "productId",
            foreignField: "_id",
            as: "productDoc",
            pipeline: [
              { $match: { status: "approved" } },
              { $project: { title: 1, category: 1, image: 1 } },
            ],
          },
        },
        { $unwind: "$productDoc" },
        { $limit: limit },
        {
          $project: {
            productId: 1,
            userName: 1,
            userImage: 1,
            rating: 1,
            comment: 1,
            createdAt: 1,
            updatedAt: 1,
            product: {
              _id: "$productDoc._id",
              title: "$productDoc.title",
              category: "$productDoc.category",
              image: "$productDoc.image",
            },
          },
        },
      ])
      .toArray();

    // Average rating shown next to the strip comes from the same pipeline
    // family — a separate, cheap aggregation over reviews of live products.
    const [ratingRow] = await db
      .collection<ReviewDoc>("review")
      .aggregate<{ _id: null; count: number; total: number }>([
        {
          $match: {
            $or: [{ removed: { $ne: true } }, { removed: { $exists: false } }],
          },
        },
        { $group: { _id: null, count: { $sum: 1 }, total: { $sum: "$rating" } } },
      ])
      .toArray();

    const count = ratingRow?.count ?? 0;

    return res.json({
      success: true,
      averageRating:
        count > 0 ? Math.round(((ratingRow?.total ?? 0) / count) * 10) / 10 : 0,
      reviewCount: count,
      reviews: reviews.map((review) => ({
        _id: String(review._id),
        productId: String(review.productId),
        userName: review.userName,
        userImage: review.userImage,
        rating: review.rating,
        comment: review.comment,
        createdAt: review.createdAt,
        product: review.product
          ? {
              _id: String(review.product._id),
              title: review.product.title,
              category: review.product.category,
              image: review.product.image,
            }
          : null,
      })),
    });
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// GET /api/reviews/mine — every review written by the logged-in buyer
// ---------------------------------------------------------------------------
router.get("/mine", authenticate, authorize("buyer"), async (req, res, next) => {
  try {
    const user = res.locals.authUser;
    const page = clampPage(req.query.page);
    const limit = clampLimit(req.query.limit);
    const skip = (page - 1) * limit;

    const db = getDB();
    const filter = { userId: user.id, removed: { $ne: true } };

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

    // Join the product title/thumbnail so the dashboard table can render
    // without a second round trip per row.
    const productIds = reviews.map((review) => review.productId);
    const products = await db
      .collection<{ _id: ObjectId; title: string; image?: string | null }>(
        "product"
      )
      .find(
        { _id: { $in: productIds } as never },
        { projection: { title: 1, image: 1 } }
      )
      .toArray();

    const productById = new Map(
      products.map((product) => [
        String(product._id),
        { title: product.title, image: product.image ?? null },
      ])
    );

    return res.json({
      success: true,
      pagination: { total, page, limit, pageSize: limit, totalPages: Math.ceil(total / limit) },
      reviews: reviews.map((review) => ({
        ...serializeReview(review),
        product: productById.get(String(review.productId)) ?? null,
      })),
    });
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// POST /api/reviews — create a review for a purchased product
// ---------------------------------------------------------------------------
router.post("/", authenticate, authorize("buyer"), async (req, res, next) => {
  try {
    const user = res.locals.authUser;
    const { productId: rawProductId, rating: rawRating, comment: rawComment } =
      req.body ?? {};

    const productId = toObjectId(rawProductId);
    if (!productId) {
      return fail(res, "A valid productId is required.");
    }

    const ratingResult = parseRating(rawRating);
    if (!ratingResult.ok) return fail(res, ratingResult.message);

    const commentResult = parseComment(rawComment);
    if (!commentResult.ok) return fail(res, commentResult.message);

    // Eligibility: owns no product being reviewed, has not already reviewed,
    // and has a paid order containing this product.
    await assertCanCreateReview(user, productId);

    const now = new Date();
    const review: Omit<ReviewDoc, "_id"> = {
      productId,
      userId: user.id,
      userName: user.name ?? "Anonymous",
      userImage: user.image ?? null,
      // Denormalised for seller/admin filtering without a join.
      sellerId:
        (
          await getDB()
            .collection<{ sellerId: string }>("product")
            .findOne({ _id: productId }, { projection: { sellerId: 1 } })
        )?.sellerId ?? "",
      rating: ratingResult.value,
      comment: commentResult.value,
      createdAt: now,
      updatedAt: now,
    };

    const db = getDB();

    try {
      const result = await db
        .collection<Omit<ReviewDoc, "_id">>("review")
        .insertOne(review);
      const created = await recomputeProductRating(productId);

      return res.status(201).json({
        success: true,
        message: "Review submitted successfully",
        review: serializeReview({ ...review, _id: result.insertedId }),
        productRating: created,
      });
    } catch (error) {
      // Unique index on {userId, productId} — two concurrent submissions.
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === 11000
      ) {
        return fail(res, new DuplicateReviewError().message, 409);
      }
      throw error;
    }
  } catch (error) {
    if (error instanceof OwnProductError) return fail(res, error.message, 403);
    if (error instanceof DuplicateReviewError)
      return fail(res, error.message, 409);
    if (error instanceof NotAPurchaserError)
      return fail(res, error.message, 403);
    if (error instanceof ReviewNotFoundError)
      return fail(res, error.message, 404);
    next(error);
  }
});

// ---------------------------------------------------------------------------
// PATCH /api/reviews/:id — update the buyer's own review
// ---------------------------------------------------------------------------
router.patch("/:id", authenticate, authorize("buyer"), async (req, res, next) => {
  try {
    const user = res.locals.authUser;
    const reviewId = toObjectId(req.params.id);

    if (!reviewId) return fail(res, "Review not found", 404);

    const ratingResult = parseRating(req.body?.rating);
    if (!ratingResult.ok) return fail(res, ratingResult.message);

    const commentResult = parseComment(req.body?.comment);
    if (!commentResult.ok) return fail(res, commentResult.message);

    const db = getDB();
    const existing = await db
      .collection<ReviewDoc>("review")
      .findOne({ _id: reviewId });

    if (!existing || existing.removed) {
      return fail(res, new ReviewNotFoundError().message, 404);
    }

    // Ownership is checked against the session identity, not the request body.
    if (existing.userId !== user.id) {
      return fail(res, new ReviewForbiddenError().message, 403);
    }

    await db.collection<ReviewDoc>("review").updateOne(
      { _id: reviewId, userId: user.id },
      {
        $set: {
          rating: ratingResult.value,
          comment: commentResult.value,
          userName: user.name ?? existing.userName,
          userImage: user.image ?? existing.userImage ?? null,
          updatedAt: new Date(),
        },
      }
    );

    const updated = await db
      .collection<ReviewDoc>("review")
      .findOne({ _id: reviewId });

    const productRating = await recomputeProductRating(existing.productId);

    return res.json({
      success: true,
      message: "Review updated successfully",
      review: updated ? serializeReview(updated) : null,
      productRating,
    });
  } catch (error) {
    if (error instanceof ReviewForbiddenError)
      return fail(res, error.message, 403);
    if (error instanceof ReviewNotFoundError)
      return fail(res, error.message, 404);
    next(error);
  }
});

// ---------------------------------------------------------------------------
// DELETE /api/reviews/:id — remove the buyer's own review
// ---------------------------------------------------------------------------
router.delete(
  "/:id",
  authenticate,
  authorize("buyer"),
  async (req, res, next) => {
    try {
      const user = res.locals.authUser;
      const reviewId = toObjectId(req.params.id);

      if (!reviewId) return fail(res, "Review not found", 404);

      const db = getDB();
      const existing = await db
        .collection<ReviewDoc>("review")
        .findOne({ _id: reviewId });

      if (!existing) return fail(res, new ReviewNotFoundError().message, 404);

      if (existing.userId !== user.id) {
        return fail(res, new ReviewForbiddenError().message, 403);
      }

      // Hard delete: the buyer owns this row and it has no downstream
      // references other than the product's aggregate rating.
      await db
        .collection<ReviewDoc>("review")
        .deleteOne({ _id: reviewId, userId: user.id });

      const productRating = await recomputeProductRating(existing.productId);

      return res.json({
        success: true,
        message: "Review deleted successfully",
        productRating,
      });
    } catch (error) {
      if (error instanceof ReviewForbiddenError)
        return fail(res, error.message, 403);
      if (error instanceof ReviewNotFoundError)
        return fail(res, error.message, 404);
      next(error);
    }
  }
);

// ---------------------------------------------------------------------------
// GET /api/reviews/eligibility?productId=… — can this buyer review it yet?
// Powers the "Write a review" button without a failed POST.
// ---------------------------------------------------------------------------
router.get(
  "/eligibility",
  authenticate,
  authorize("buyer"),
  async (req, res, next) => {
    try {
      const user = res.locals.authUser;
      const productId = toObjectId(req.query.productId);

      if (!productId) return fail(res, "A valid productId is required.");

      const db = getDB();

      const [product, existingReview, purchased] = await Promise.all([
        db
          .collection<{ sellerId: string }>("product")
          .findOne({ _id: productId }, { projection: { sellerId: 1 } }),
        db
          .collection<ReviewDoc>("review")
          .findOne(
            { productId, userId: user.id },
            { projection: { _id: 1, rating: 1, comment: 1 } }
          ),
        hasPaidPurchase(user.id, productId),
      ]);

      if (!product) return fail(res, "Product not found", 404);

      return res.json({
        success: true,
        eligible: purchased && product.sellerId !== user.id && !existingReview,
        hasPurchased: purchased,
        isOwnProduct: product.sellerId === user.id,
        existingReview: existingReview
          ? {
              _id: String(existingReview._id),
              rating: existingReview.rating,
              comment: existingReview.comment,
            }
          : null,
        reason: !purchased
          ? "You can only review products you have purchased."
          : product.sellerId === user.id
            ? "Sellers cannot review their own products."
            : existingReview
              ? "You have already reviewed this product."
              : null,
      });
    } catch (error) {
      next(error);
    }
  }
);

export default router;
