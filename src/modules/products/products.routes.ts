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
  description: 1,
  price: 1,
  currency: 1,
  category: 1,
  image: 1,
  tags: 1,
  status: 1,
  totalSales: 1,
  averageRating: 1,
  reviewCount: 1,
  createdAt: 1,
  updatedAt: 1,
} as const;

export const OBJECT_ID_PATTERN = /^[a-fA-F0-9]{24}$/;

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

    // Only approved products are publicly visible — pending, rejected or
    // archived products can never appear here, regardless of other params.
    const filter: Record<string, unknown> = {
      status: "approved",
    };

    if (category) {
      filter.category = category;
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
      filter.price = range;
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

    return res.json({
      success: true,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
      products,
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

    const product = await getDB()
      .collection("product")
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

    return res.json({
      success: true,
      product,
    });
  } catch (error) {
    next(error);
  }
});

export default router;
