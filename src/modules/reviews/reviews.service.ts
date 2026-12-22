import { ObjectId } from "mongodb";
import { getDB } from "../../config/db.js";

/**
 * Review domain logic shared by the public product page, the buyer dashboard,
 * the seller dashboard and admin moderation.
 *
 * Marketplace rules enforced here (never in the browser):
 *   - Only a buyer who actually PAID for a product may review it.
 *   - One review per buyer per product (backed by a unique index).
 *   - A seller can never review their own product.
 *   - Only the author may edit or delete their review.
 *   - `product.averageRating` / `product.reviewCount` are recomputed from the
 *     review collection after every write, so the product page never shows a
 *     stale or client-supplied rating.
 */

export interface ReviewDoc {
  _id: ObjectId;
  productId: ObjectId;
  /** String id of the buyer who wrote the review. */
  userId: string;
  /** Denormalised so lists do not need a join for every row. */
  userName: string;
  userImage?: string | null;
  sellerId: string;
  rating: number;
  comment: string;
  /** Set when the review is removed by an admin (kept for auditing). */
  removed?: boolean;
  removedReason?: string;
  removedBy?: string;
  createdAt: Date;
  updatedAt: Date;
}

export const MIN_RATING = 1;
export const MAX_RATING = 5;
export const MIN_COMMENT_LENGTH = 3;
export const MAX_COMMENT_LENGTH = 1000;
const MAX_LIST_LIMIT = 50;
const DEFAULT_LIST_LIMIT = 10;

export class NotAPurchaserError extends Error {
  constructor(message = "You can only review products you have purchased.") {
    super(message);
    this.name = "NotAPurchaserError";
  }
}

export class OwnProductError extends Error {
  constructor(message = "Sellers cannot review their own products.") {
    super(message);
    this.name = "OwnProductError";
  }
}

export class DuplicateReviewError extends Error {
  constructor(message = "You have already reviewed this product.") {
    super(message);
    this.name = "DuplicateReviewError";
  }
}

export class ReviewNotFoundError extends Error {
  constructor(message = "Review not found") {
    super(message);
    this.name = "ReviewNotFoundError";
  }
}

export class ReviewForbiddenError extends Error {
  constructor(message = "You can only modify your own review.") {
    super(message);
    this.name = "ReviewForbiddenError";
  }
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };

export function parseRating(raw: unknown): Parsed<number> {
  const rating = typeof raw === "string" ? Number(raw) : raw;

  if (typeof rating !== "number" || !Number.isFinite(rating)) {
    return { ok: false, message: "Rating must be a number." };
  }

  if (!Number.isInteger(rating) || rating < MIN_RATING || rating > MAX_RATING) {
    return {
      ok: false,
      message: `Rating must be a whole number between ${MIN_RATING} and ${MAX_RATING}.`,
    };
  }

  return { ok: true, value: rating };
}

export function parseComment(raw: unknown): Parsed<string> {
  if (typeof raw !== "string") {
    return { ok: false, message: "Comment is required." };
  }

  const comment = raw.trim();

  if (comment.length < MIN_COMMENT_LENGTH) {
    return {
      ok: false,
      message: `Comment must be at least ${MIN_COMMENT_LENGTH} characters.`,
    };
  }

  if (comment.length > MAX_COMMENT_LENGTH) {
    return {
      ok: false,
      message: `Comment must be at most ${MAX_COMMENT_LENGTH} characters.`,
    };
  }

  return { ok: true, value: comment };
}

export function toObjectId(value: unknown): ObjectId | null {
  if (value instanceof ObjectId) return value;
  if (typeof value === "string" && /^[a-fA-F0-9]{24}$/.test(value)) {
    if (ObjectId.isValid(value)) return new ObjectId(value);
  }
  return null;
}

/** Clamps a requested page size into the allowed range. */
export function clampLimit(raw: unknown, fallback = DEFAULT_LIST_LIMIT): number {
  const value = typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isFinite(value) || value < 1) return fallback;
  return Math.min(MAX_LIST_LIMIT, Math.floor(value));
}

export function clampPage(raw: unknown): number {
  const value = typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isFinite(value) || value < 1) return 1;
  return Math.floor(value);
}

/**
 * Confirms the buyer actually PAID for this product.
 *
 * Matches on the order's immutable item snapshot (`items.productId`) rather
 * than the live product document, so a product id that was re-created or a
 * pending/failed/cancelled order never grants review rights.
 */
export async function hasPaidPurchase(
  buyerId: string,
  productId: ObjectId
): Promise<boolean> {
  const order = await getDB()
    .collection("order")
    .findOne(
      {
        buyerId,
        orderStatus: "paid",
        paymentStatus: "paid",
        "items.productId": productId,
      },
      { projection: { _id: 1 } }
    );

  return order !== null;
}

/**
 * Recomputes `averageRating` and `reviewCount` for a product directly from
 * the review collection (removed reviews excluded) and writes the result back
 * to the product document in the same call path as the review mutation.
 */
export async function recomputeProductRating(
  productId: ObjectId
): Promise<{ averageRating: number; reviewCount: number }> {
  const [rows] = await getDB()
    .collection<ReviewDoc>("review")
    .aggregate<{ _id: null; count: number; total: number }>([
      {
        $match: {
          productId,
          $or: [{ removed: { $ne: true } }, { removed: { $exists: false } }],
        },
      },
      {
        $group: {
          _id: null,
          count: { $sum: 1 },
          total: { $sum: "$rating" },
        },
      },
    ])
    .toArray();

  const count = rows?.count ?? 0;
  const averageRating =
    count > 0 ? Math.round(((rows?.total ?? 0) / count) * 10) / 10 : 0;

  await getDB()
    .collection("product")
    .updateOne(
      { _id: productId },
      { $set: { averageRating, reviewCount: count, updatedAt: new Date() } }
    );

  return { averageRating, reviewCount: count };
}

/**
 * Enforces the eligibility rules for creating a review. Throws the specific
 * error class so the route can map it onto the right HTTP status.
 */
export async function assertCanCreateReview(
  user: { id: string; role?: string },
  productId: ObjectId
): Promise<void> {
  const db = getDB();

  const product = await db
    .collection<{ _id: ObjectId; sellerId: string; status: string }>("product")
    .findOne(
      { _id: productId },
      { projection: { sellerId: 1, status: 1 } }
    );

  if (!product) {
    throw new ReviewNotFoundError("Product not found");
  }

  if (product.sellerId === user.id) {
    throw new OwnProductError();
  }

  const alreadyReviewed = await db
    .collection<ReviewDoc>("review")
    .findOne(
      { productId, userId: user.id },
      { projection: { _id: 1 } }
    );

  if (alreadyReviewed) {
    throw new DuplicateReviewError();
  }

  const purchased = await hasPaidPurchase(user.id, productId);
  if (!purchased) {
    throw new NotAPurchaserError();
  }
}

/** Public shape for a review row. Never exposes `removedBy` internals. */
export function serializeReview(review: ReviewDoc) {
  return {
    _id: String(review._id),
    productId: String(review.productId),
    userId: review.userId,
    userName: review.userName,
    userImage: review.userImage ?? null,
    rating: review.rating,
    comment: review.comment,
    createdAt: review.createdAt,
    updatedAt: review.updatedAt,
  };
}
