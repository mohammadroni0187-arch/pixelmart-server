
import type { Db } from "mongodb";

/**
 * Index definitions for every collection the marketplace queries on a
 * hot path. Running them once at startup (instead of lazily inside request
 * handlers) means the first user request never pays an index-creation
 * round trip, and duplicate `createIndex` calls are avoided.
 *
 * Only indexes that back a real query are listed — see the assignment's
 * "MongoDB Aggregation and Database Optimization" challenge.
 */
interface IndexSpec {
  collection: string;
  key: Record<string, 1 | -1>;
  options?: Record<string, unknown>;
}

const INDEXES: IndexSpec[] = [
  // --- Products: public listing is always status-scoped -------------------
  // Public catalog: {status, createdAt} covers the default "newest" sort.
  { collection: "product", key: { status: 1, createdAt: -1 } },
  { collection: "product", key: { status: 1, category: 1, price: 1 } },
  { collection: "product", key: { status: 1, totalSales: -1 } },
  { collection: "product", key: { status: 1, averageRating: -1 } },
  // Seller dashboard: "my products" filtered by seller + status.
  { collection: "product", key: { sellerId: 1, status: 1, createdAt: -1 } },
  // A product file can back at most one product (enforced in application code).
  {
    collection: "product",
    key: { fileId: 1 },
    options: { unique: true, sparse: true },
  },

  // --- Users: admin user table + login lookups ----------------------------
  { collection: "user", key: { email: 1 }, options: { unique: true } },
  { collection: "user", key: { role: 1, createdAt: -1 } },

  // --- Orders: buyer history, seller sales ledger, admin order table ------
  { collection: "order", key: { tranId: 1 }, options: { unique: true } },
  { collection: "order", key: { buyerId: 1, createdAt: -1 } },
  { collection: "order", key: { orderStatus: 1, createdAt: -1 } },
  // Powers the seller earnings/sales aggregation ($match on items.sellerId).
  { collection: "order", key: { "items.sellerId": 1, orderStatus: 1 } },
  { collection: "order", key: { paymentStatus: 1, createdAt: -1 } },

  // --- Cart: one row per user+product --------------------------------------
  {
    collection: "cartItem",
    key: { userId: 1, productId: 1 },
    options: { unique: true },
  },

  // --- Private product files ----------------------------------------------
  { collection: "productFile", key: { userId: 1, createdAt: -1 } },

  // --- Reviews: product page, buyer list, admin moderation -----------------
  { collection: "review", key: { productId: 1, createdAt: -1 } },
  {
    collection: "review",
    key: { userId: 1, productId: 1 },
    options: { unique: true }, // one review per buyer per product
  },
  { collection: "review", key: { rating: 1, createdAt: -1 } },

  // --- Seller applications: applicant status + admin queue ------------------
  // Partial unique index: at most ONE pending application per user. The
  // insert path relies on the 11000 duplicate-key error from this index.
  {
    collection: "sellerApplication",
    key: { userId: 1 },
    options: {
      unique: true,
      partialFilterExpression: { status: "pending" },
    },
  },
  { collection: "sellerApplication", key: { status: 1, createdAt: -1 } },
];

let ensurePromise: Promise<void> | null = null;

/**
 * Creates every index above. Idempotent and safe to call concurrently —
 * `createIndex` is a no-op when the index already exists with the same spec.
 * Failures are logged but never block server startup: a missing index degrades
 * performance, not correctness.
 */
export function ensureIndexes(db: Db): Promise<void> {
  if (!ensurePromise) {
    ensurePromise = (async () => {
      for (const spec of INDEXES) {
        try {
          await db
            .collection(spec.collection)
            .createIndex(spec.key, (spec.options ?? {}) as never);
        } catch (error) {
          console.error(
            "[indexes] failed to ensure index on",
            spec.collection,
            JSON.stringify(spec.key),
            error instanceof Error ? error.message : "unknown error"
          );
        }
      }

      console.log("[indexes] marketplace indexes ensured");
    })().catch((error) => {
      // Reset so a later call can retry after a transient DB failure.
      ensurePromise = null;
      throw error;
    });
  }

  return ensurePromise;
}
