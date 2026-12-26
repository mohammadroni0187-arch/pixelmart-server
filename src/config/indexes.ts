
import {
  type Db,
  type IndexOptions,
} from "mongodb";

/**
 * Index definitions for marketplace query paths.
 */
interface IndexSpec {
  collection: string;
  key: Record<string, 1 | -1>;
  options?: IndexOptions;
}

const INDEXES: IndexSpec[] = [
  // Products
  { collection: "product", key: { status: 1, createdAt: -1 } },
  { collection: "product", key: { status: 1, category: 1, price: 1 } },
  { collection: "product", key: { status: 1, totalSales: -1 } },
  { collection: "product", key: { status: 1, averageRating: -1 } },
  { collection: "product", key: { sellerId: 1, status: 1, createdAt: -1 } },
  {
    collection: "product",
    key: { fileId: 1 },
    options: { unique: true, sparse: true },
  },

  // Users
  { collection: "user", key: { email: 1 }, options: { unique: true } },
  { collection: "user", key: { role: 1, createdAt: -1 } },

  // Orders
  { collection: "order", key: { tranId: 1 }, options: { unique: true } },
  { collection: "order", key: { buyerId: 1, createdAt: -1 } },
  { collection: "order", key: { orderStatus: 1, createdAt: -1 } },
  { collection: "order", key: { "items.sellerId": 1, orderStatus: 1 } },
  { collection: "order", key: { paymentStatus: 1, createdAt: -1 } },

  // Cart
  {
    collection: "cartItem",
    key: { userId: 1, productId: 1 },
    options: { unique: true },
  },

  // Private product files
  { collection: "productFile", key: { userId: 1, createdAt: -1 } },

  // Reviews
  { collection: "review", key: { productId: 1, createdAt: -1 } },
  {
    collection: "review",
    key: { userId: 1, productId: 1 },
    options: { unique: true },
  },
  { collection: "review", key: { rating: 1, createdAt: -1 } },

  // Seller applications
  {
    collection: "sellerApplication",
    key: { userId: 1 },
    options: {
      unique: true,
      partialFilterExpression: { status: "pending" },
    },
  },
  { collection: "sellerApplication", key: { status: 1, createdAt: -1 } },

  // Download history
  { collection: "downloadEvent", key: { userId: 1, downloadedAt: -1 } },
];

interface ExistingIndex {
  key: Record<string, unknown>;
  unique?: boolean;
  sparse?: boolean;
  partialFilterExpression?: Record<string, unknown>;
}

let ensurePromise: Promise<void> | null = null;

function sameKey(
  existing: Record<string, unknown>,
  desired: Record<string, 1 | -1>
): boolean {
  const existingKeys = Object.keys(existing);
  const desiredKeys = Object.keys(desired);

  return (
    existingKeys.length === desiredKeys.length &&
    existingKeys.every(
      (key, index) =>
        key === desiredKeys[index] &&
        existing[key] === desired[key]
    )
  );
}

function isNamespaceNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === 26
  );
}

function isConnectionError(error: unknown): boolean {
  const name =
    typeof error === "object" && error !== null && "name" in error
      ? (error as { name?: unknown }).name
      : undefined;

  return (
    name === "MongoTopologyClosedError" ||
    name === "MongoNotConnectedError" ||
    name === "MongoNetworkError" ||
    name === "MongoServerSelectionError" ||
    name === "MongoNetworkTimeoutError"
  );
}

function sameOptions(
  existing: ExistingIndex,
  desired: IndexOptions | undefined
): boolean {
  return (
    Boolean(existing.unique) === Boolean(desired?.unique) &&
    Boolean(existing.sparse) === Boolean(desired?.sparse) &&
    JSON.stringify(existing.partialFilterExpression ?? null) ===
      JSON.stringify(desired?.partialFilterExpression ?? null)
  );
}

export function ensureIndexes(db: Db): Promise<void> {
  if (ensurePromise) {
    return ensurePromise;
  }

  ensurePromise = (async () => {
    const existingByCollection = new Map<string, ExistingIndex[]>();

    for (const spec of INDEXES) {
      try {
        let existing = existingByCollection.get(spec.collection);

        if (!existing) {
          try {
            existing = (await db
              .collection(spec.collection)
              .indexes()) as ExistingIndex[];
          } catch (error) {
            if (isNamespaceNotFound(error)) {
              existing = [];
            } else {
              throw error;
            }
          }

          existingByCollection.set(spec.collection, existing);
        }

        const alreadyExists = existing.some(
          (index) =>
            sameKey(index.key, spec.key) &&
            sameOptions(index, spec.options)
        );

        if (alreadyExists) {
          continue;
        }

        await db
          .collection(spec.collection)
          .createIndex(spec.key, spec.options);

        existing.push({
          key: spec.key,
          unique: spec.options?.unique,
          sparse: spec.options?.sparse,
          partialFilterExpression:
            spec.options?.partialFilterExpression as
              | Record<string, unknown>
              | undefined,
        });
      } catch (error) {
        // Connection errors must propagate so a later call can retry.
        if (isConnectionError(error)) {
          throw error;
        }

        // Non-connection index errors are logged without blocking startup.
        console.error(
          "[indexes] failed to ensure index:",
          spec.collection,
          JSON.stringify(spec.key),
          error instanceof Error ? error.message : "unknown error"
        );
      }
    }

    console.log("[indexes] marketplace indexes ensured");
  })().catch((error) => {
    // Allow a later call to retry after a failed connection operation.
    ensurePromise = null;
    throw error;
  });

  return ensurePromise;
}
