import { Router } from "express";
import type { Response } from "express";
import { ObjectId } from "mongodb";
import { getDB } from "../../config/db.js";

const router = Router();

/**
 * Explicit allowlist of fields safe to expose on public product endpoints.
 * Using an allowlist guarantees internal identifiers and private storage
 * metadata (such as `fileId`, Cloudinary URLs, `publicId`, `reviewedBy`,
 * `reviewedAt`, or `rejectionReason`) can never leak into public responses.
 */
export const PUBLIC_PRODUCT_PROJECTION = {
  _id: 1,
  sellerId: 1,
  title: 1,
  shortDescription: 1,
  description: 1,
  price: 1,
  discountPrice: 1,
  currency: 1,
  category: 1,
  image: 1,
  previewImages: 1,
  fileType: 1,
  fileSize: 1,
  tags: 1,
  status: 1,
  totalSales: 1,
  averageRating: 1,
  reviewCount: 1,
  createdAt: 1,
  updatedAt: 1,
} as const;

export const OBJECT_ID_PATTERN = /^[a-fA-F0-9]{24}$/;

/** Public seller fields safe to expose on unauthenticated product responses. */
export interface SellerPublicInfo {
  id: string;
  name: string;
  image: string | null;
  verified: boolean;
}

/** Subset of the `user` document needed to build `SellerPublicInfo`. */
interface SellerUserDoc {
  _id: ObjectId;
  name: string;
  image?: string | null;
  bio?: string | null;
  role?: string;
  publicProfile?: {
    displayName?: string;
    storeName?: string;
    avatar?: string | null;
    verified?: boolean;
  };
}

interface FeaturedCreatorRow {
  _id: string;
  productCount: number;
}

/**
 * Allowed `sort` values → MongoDB sort specs. Sorting always happens
 * server-side; unknown values are rejected (400) instead of silently ignored.
 */
const SORT_SPECS: Record<string, Record<string, 1 | -1>> = {
  newest: { createdAt: -1, _id: -1 },
  price_asc: { price: 1, _id: 1 },
  price_desc: { price: -1, _id: 1 },
  best_selling: { totalSales: -1, createdAt: -1 },
};
const DEFAULT_SORT = "newest";

// Bounds mirror the validation applied when products are created
// (seller routes: category 2–50 chars, price $0.01–$10,000).
const MAX_SEARCH_LENGTH = 100;
const MAX_CATEGORY_LENGTH = 50;
const MAX_PRICE = 10000;
const MAX_LIMIT = 20;
const DEFAULT_LIMIT = 12;

/** Digital asset types a seller may declare when publishing a product. */
export const FILE_TYPES = [
  "zip",
  "pdf",
  "png",
  "jpg",
  "webp",
  "fig",
  "sketch",
  "ai",
  "psd",
  "mp4",
  "other",
] as const;

type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };

/** First trimmed string value of a query param, or undefined when absent/empty. */
function firstString(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed;
}

/** Free-text query value: trimmed and truncated so it cannot blow up the regex. */
function boundedString(raw: unknown, maxLength: number): string {
  return (firstString(raw) ?? "").slice(0, maxLength);
}

/** Positive integer with fallback (non-numeric/garbage falls back to the default). */
function positiveInt(raw: unknown, fallback: number): number {
  const value = firstString(raw);
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.floor(parsed);
}

/** Optional price bound: absent → undefined, otherwise validated 0–10,000. */
function parsePrice(raw: unknown, name: string): Parsed<number | undefined> {
  const value = firstString(raw);
  if (value === undefined) return { ok: true, value: undefined };

  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return {
      ok: false,
      message: `${name} must be a number between 0 and ${MAX_PRICE}.`,
    };
  }
  if (parsed < 0 || parsed > MAX_PRICE) {
    return {
      ok: false,
      message: `${name} must be between 0 and ${MAX_PRICE}.`,
    };
  }
  return { ok: true, value: parsed };
}

function badRequest(res: Response, message: string) {
  return res.status(400).json({ success: false, message });
}

/**
 * Attaches public seller information (store/display name, avatar, verification
 * badge) to product rows.
 *
 * Done as a batch lookup rather than a per-row `$lookup` so a page of 12
 * products costs exactly one extra indexed query instead of 12. Only public,
 * non-sensitive fields are copied — never the seller's email or role.
 */
async function attachSellerInfo<T extends { sellerId?: unknown }>(
  db: ReturnType<typeof getDB>,
  products: T[]
): Promise<Array<T & { seller: SellerPublicInfo | null }>> {
  const sellerIds = Array.from(
    new Set(
      products
        .map((product) => product.sellerId)
        .filter((id): id is string => typeof id === "string" && id !== "")
    )
  );

  const objectIds = sellerIds
    .map((id) => (ObjectId.isValid(id) ? new ObjectId(id) : null))
    .filter((id): id is ObjectId => id !== null);

  const sellers =
    objectIds.length === 0
      ? []
      : await db
          .collection<SellerUserDoc>("user")
          .find(
            { _id: { $in: objectIds } as never },
            {
              projection: {
                name: 1,
                image: 1,
                "publicProfile.displayName": 1,
                "publicProfile.storeName": 1,
                "publicProfile.avatar": 1,
                "publicProfile.verified": 1,
              },
            }
          )
          .toArray();

  const sellerById = new Map(
    sellers.map((seller) => [
      String(seller._id),
      {
        id: String(seller._id),
        name:
          seller.publicProfile?.displayName ||
          seller.publicProfile?.storeName ||
          seller.name ||
          "Creator",
        image: seller.publicProfile?.avatar ?? seller.image ?? null,
        verified: seller.publicProfile?.verified === true,
      } satisfies SellerPublicInfo,
    ])
  );

  return products.map((product) => ({
    ...product,
    seller:
      typeof product.sellerId === "string"
        ? (sellerById.get(product.sellerId) ?? null)
        : null,
  }));
}

router.get("/", async (req, res, next) => {
  try {
    const search = boundedString(req.query.search, MAX_SEARCH_LENGTH);
    const category = boundedString(req.query.category, MAX_CATEGORY_LENGTH);

    // Pagination: same clamping behaviour as before (page >= 1, limit 1–20),
    // with non-numeric input falling back to the defaults.
    const page = positiveInt(req.query.page, 1);
    const limit = Math.min(
      MAX_LIMIT,
      positiveInt(req.query.limit, DEFAULT_LIMIT)
    );
    const skip = (page - 1) * limit;

    // Sorting: strict whitelist.
    const requestedSort = firstString(req.query.sort);
    if (requestedSort && !(requestedSort in SORT_SPECS)) {
      return badRequest(
        res,
        `Invalid sort. Use one of: ${Object.keys(SORT_SPECS).join(", ")}.`
      );
    }
    const sortSpec =
      SORT_SPECS[requestedSort ?? DEFAULT_SORT] ?? SORT_SPECS[DEFAULT_SORT];

    // Price range: optional inclusive bounds on `price` (USD).
    const minResult = parsePrice(req.query.minPrice, "minPrice");
    if (!minResult.ok) return badRequest(res, minResult.message);
    const maxResult = parsePrice(req.query.maxPrice, "maxPrice");
    if (!maxResult.ok) return badRequest(res, maxResult.message);

    const minPrice = minResult.value;
    const maxPrice = maxResult.value;
    if (minPrice !== undefined && maxPrice !== undefined && minPrice > maxPrice) {
      return badRequest(res, "minPrice cannot be greater than maxPrice.");
    }

    // Rating filter: minimum average rating (1–5).
    const minRatingRaw = firstString(req.query.minRating);
    let minRating: number | undefined;
    if (minRatingRaw !== undefined) {
      const parsed = Number(minRatingRaw);
      if (!Number.isFinite(parsed) || parsed < 1 || parsed > 5) {
        return badRequest(res, "minRating must be between 1 and 5.");
      }
      minRating = parsed;
    }

    // File type filter: must be one of the permitted digital asset types.
    const fileType = firstString(req.query.fileType);
    if (fileType && !(FILE_TYPES as readonly string[]).includes(fileType)) {
      return badRequest(
        res,
        `Invalid fileType. Use one of: ${FILE_TYPES.join(", ")}.`
      );
    }

    // Discount filter: `onSale=true` returns only products that currently
    // advertise a sale price lower than the regular price.
    const onSaleRaw = firstString(req.query.onSale);
    let onSale = false;
    if (onSaleRaw !== undefined) {
      if (!["true", "false", "1", "0"].includes(onSaleRaw.toLowerCase())) {
        return badRequest(res, "onSale must be 'true' or 'false'.");
      }
      onSale = onSaleRaw.toLowerCase() === "true" || onSaleRaw === "1";
    }

    // Only approved products are publicly visible — pending, rejected or
    // archived products can never appear here, regardless of other params.
    const filter: Record<string, unknown> = {
      status: "approved",
    };

    if (category) {
      filter.category = category;
    }

    if (fileType) {
      filter.fileType = fileType;
    }

    if (minRating !== undefined) {
      // Products that have never been rated store 0, so a rating filter must
      // exclude them explicitly rather than relying on a missing field.
      filter.averageRating = { $gte: minRating };
    }

    if (onSale) {
      // A sale price is only a discount when it is strictly below the
      // regular price. `$expr` compares the two fields; the explicit
      // `discountPrice` condition excludes rows where the field is missing
      // (in BSON sort order `null` compares lower than any number).
      filter.discountPrice = { $exists: true, $ne: null, $gt: 0 };
      filter.$expr = { $lt: ["$discountPrice", "$price"] };
    }

    if (search) {
      const safeSearch = search.replace(
        /[.*+?^${}()|[\]\\]/g,
        "\\$&"
      );

      filter.$or = [
        { title: { $regex: safeSearch, $options: "i" } },
        { description: { $regex: safeSearch, $options: "i" } },
        { tags: { $regex: safeSearch, $options: "i" } },
      ];
    }

    if (minPrice !== undefined || maxPrice !== undefined) {
      const range: Record<string, number> = {};
      if (minPrice !== undefined) range.$gte = minPrice;
      if (maxPrice !== undefined) range.$lte = maxPrice;
      // While browsing a sale, the price range must match what the buyer
      // actually pays — so it filters on the discounted price instead.
      if (onSale) {
        filter.discountPrice = {
          $exists: true,
          $ne: null,
          // No explicit lower bound => a sale price must still be positive.
          ...(range.$gte === undefined ? { $gt: 0 } : {}),
          ...range,
        };
      } else {
        filter.price = range;
      }
    }

    const db = getDB();

    const [products, total] = await Promise.all([
      db
        .collection("product")
        .find(filter)
        .project(PUBLIC_PRODUCT_PROJECTION)
        .sort(sortSpec)
        .skip(skip)
        .limit(limit)
        .toArray(),

      db.collection("product").countDocuments(filter),
    ]);

    const withSellers = await attachSellerInfo(db, products);

    return res.json({
      success: true,
      pagination: {
        total,
        page,
        limit,
        pageSize: limit,
        totalPages: Math.ceil(total / limit),
      },
      products: withSellers,
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/products/featured — the homepage "Featured Products" shelf.
 *
 * Always exactly up to six (FEATURED_COUNT) currently approved products,
 * newest first, with the same public projection and seller join as the list
 * endpoint. The count is enforced server-side so the homepage can never show
 * a stale or oversized shelf, and it stays dynamic: as products are approved
 * or archived the shelf updates on the next request.
 */
const FEATURED_COUNT = 6;

router.get("/featured", async (_req, res, next) => {
  try {
    const db = getDB();

    const products = await db
      .collection("product")
      .find({ status: "approved" })
      .project(PUBLIC_PRODUCT_PROJECTION)
      .sort({ createdAt: -1, _id: -1 })
      .limit(FEATURED_COUNT)
      .toArray();

    const withSellers = await attachSellerInfo(db, products);

    return res.json({
      success: true,
      count: withSellers.length,
      products: withSellers,
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/products/:id/reviews — verified-customer reviews for a product.
 *
 * Public and read-only: removed (moderated) reviews are excluded and only
 * approved products expose their reviews.
 */
router.get("/:id/reviews", async (req, res, next) => {
  try {
    const { id } = req.params;

    if (!OBJECT_ID_PATTERN.test(id) || !ObjectId.isValid(id)) {
      return res.status(404).json({
        success: false,
        message: "Product not found",
      });
    }

    const productId = new ObjectId(id);
    const db = getDB();

    const product = await db
      .collection("product")
      .findOne(
        { _id: productId, status: "approved" },
        { projection: { _id: 1, averageRating: 1, reviewCount: 1 } }
      );

    if (!product) {
      return res.status(404).json({
        success: false,
        message: "Product not found",
      });
    }

    const page = positiveInt(req.query.page, 1);
    const limit = Math.min(50, positiveInt(req.query.limit, 10));
    const skip = (page - 1) * limit;

    const filter = {
      productId,
      $or: [{ removed: { $ne: true } }, { removed: { $exists: false } }],
    };

    const [reviews, total] = await Promise.all([
      db
        .collection("review")
        .find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .toArray(),
      db.collection("review").countDocuments(filter),
    ]);

    return res.json({
      success: true,
      averageRating: product.averageRating ?? 0,
      reviewCount: product.reviewCount ?? 0,
      pagination: { total, page, limit, pageSize: limit, totalPages: Math.ceil(total / limit) },
      reviews: reviews.map((review) => ({
        _id: String(review._id),
        productId: String(review.productId),
        userName: review.userName,
        userImage: review.userImage ?? null,
        rating: review.rating,
        comment: review.comment,
        createdAt: review.createdAt,
        updatedAt: review.updatedAt,
      })),
    });
  } catch (error) {
    next(error);
  }
});

router.get("/creators/featured", async (_req, res, next) => {
  try {
    const db = getDB();
    const creators = await db
      .collection("product")
      .aggregate<FeaturedCreatorRow>([
        { $match: { status: "approved" } },
        { $group: { _id: "$sellerId", productCount: { $sum: 1 } } },
        { $sort: { productCount: -1, _id: 1 } },
        { $limit: 6 },
      ])
      .toArray();

    const ids = creators
      .map((creator) =>
        ObjectId.isValid(creator._id) ? new ObjectId(creator._id) : null
      )
      .filter((id): id is ObjectId => id !== null);
    const users =
      ids.length === 0
        ? []
        : await db
            .collection<SellerUserDoc>("user")
            .find(
              { _id: { $in: ids } as never, role: "seller" },
              {
                projection: {
                  name: 1,
                  image: 1,
                  "publicProfile.displayName": 1,
                  "publicProfile.storeName": 1,
                  "publicProfile.avatar": 1,
                  "publicProfile.verified": 1,
                },
              }
            )
            .toArray();
    const usersById = new Map(users.map((user) => [String(user._id), user]));

    return res.json({
      success: true,
      creators: creators.flatMap((creator) => {
        const user = usersById.get(creator._id);
        if (!user) return [];
        return [{
          id: creator._id,
          name:
            user.publicProfile?.displayName ||
            user.publicProfile?.storeName ||
            user.name,
          image: user.publicProfile?.avatar ?? user.image ?? null,
          verified: user.publicProfile?.verified === true,
          publishedProductCount: creator.productCount,
        }];
      }),
    });
  } catch (error) {
    next(error);
  }
});

router.get("/creators/:id", async (req, res, next) => {
  try {
    const id = req.params.id;
    if (!OBJECT_ID_PATTERN.test(id) || !ObjectId.isValid(id)) {
      return res.status(404).json({ success: false, message: "Creator not found" });
    }

    const db = getDB();
    const [user, products] = await Promise.all([
      db.collection<SellerUserDoc>("user").findOne(
        { _id: new ObjectId(id), role: "seller" } as never,
        {
          projection: {
            name: 1,
            image: 1,
            bio: 1,
            "publicProfile.displayName": 1,
            "publicProfile.storeName": 1,
            "publicProfile.avatar": 1,
            "publicProfile.verified": 1,
          },
        }
      ),
      db
        .collection("product")
        .find({ sellerId: id, status: "approved" })
        .project(PUBLIC_PRODUCT_PROJECTION)
        .sort({ createdAt: -1, _id: -1 })
        .toArray(),
    ]);

    if (!user || products.length === 0) {
      return res.status(404).json({ success: false, message: "Creator not found" });
    }

    return res.json({
      success: true,
      creator: {
        id,
        name:
          user.publicProfile?.displayName ||
          user.publicProfile?.storeName ||
          user.name,
        image: user.publicProfile?.avatar ?? user.image ?? null,
        bio: user.bio ?? null,
        verified: user.publicProfile?.verified === true,
        publishedProductCount: products.length,
      },
      products: await attachSellerInfo(db, products),
    });
  } catch (error) {
    next(error);
  }
});

router.get("/:id", async (req, res, next) => {
  try {
    const { id } = req.params;

    if (!OBJECT_ID_PATTERN.test(id) || !ObjectId.isValid(id)) {
      return res.status(404).json({
        success: false,
        message: "Product not found",
      });
    }

    const db = getDB();

    const product = await db
      .collection<{ sellerId?: unknown }>("product")
      .findOne(
        {
          _id: new ObjectId(id),
          status: "approved",
        },
        {
          projection: PUBLIC_PRODUCT_PROJECTION,
        }
      );

    if (!product) {
      return res.status(404).json({
        success: false,
        message: "Product not found",
      });
    }

    const [withSeller] = await attachSellerInfo(db, [product]);

    return res.json({
      success: true,
      product: withSeller,
    });
  } catch (error) {
    next(error);
  }
});

export default router;
