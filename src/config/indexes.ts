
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

  // --- Buyer download history (paginated, newest first) --------------------
  { collection: "downloadEvent", key: { userId: 1, downloadedAt: -1 } },
];

let ensurePromise: Promise<void> | null = null;

function sameKey(
  a: Record<string, unknown>,
  b: Record<string, 1 | -1>
): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k, index) => k === keysB[index] && a[k] === b[k]);
}

function isNamespaceNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === 26
  );
}

/**
 * Creates every index above. Idempotent and safe to call concurrently —
 * skips indexes that already exist under another name (e.g. Better Auth's
 * `user_email_uidx` or module-level named indexes) so startup never emits
 * `Index already exists with a different name` warnings or drops indexes.
 * Failures are logged but never block server startup.
 */
export function ensureIndexes(db: Db): Promise<void> {
  if (!ensurePromise) {
    ensurePromise = (async () => {
      const existingByCollection = new Map<
        string,
        Array<{
          key: Record<string, unknown>;
          unique?: boolean;
          partialFilterExpression?: Record<string, unknown>;
        }>
      >();

      for (const spec of INDEXES) {
        try {
          let existing = existingByCollection.get(spec.collection);
          if (!existing) {
            try {
              existing = (await db
                .collection(spec.collection)
                .indexes()) as Array<{
                key: Record<string, unknown>;
                unique?: boolean;
                partialFilterExpression?: Record<string, unknown>;
              }>;
            } catch (err) {
              if (isNamespaceNotFound(err)) {
                existing = [];
              } else {
                throw err;
              }
            }
            existingByCollection.set(spec.collection, existing);
          }

          const wantUnique = Boolean(spec.options?.unique);
          const wantPartial = JSON.stringify(
            spec.options?.partialFilterExpression ?? null
          );

          const alreadyExists = existing.some(
            (idx) =>
              sameKey(idx.key, spec.key) &&
              Boolean(idx.unique) === wantUnique &&
              JSON.stringify(idx.partialFilterExpression ?? null) === wantPartial
          );

          if (alreadyExists) continue;

          await db
            .collection(spec.collection)
            .createIndex(spec.key, (spec.options ?? {}) as never);

          existing.push({
            key: spec.key,
            unique: wantUnique,
            partialFilterExpression: spec.options
              ?.partialFilterExpression as Record<string, unknown> | undefined,
          });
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
