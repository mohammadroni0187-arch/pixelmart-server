import { createHash, randomBytes } from "node:crypto";
import { ObjectId } from "mongodb";
import { getDB } from "../../config/db.js";

export type OrderStatus = "pending" | "paid" | "failed" | "cancelled";
export type PaymentStatus = "pending" | "paid" | "failed" | "cancelled";

export interface OrderItemSnapshot {
  productId: ObjectId;
  sellerId: string;
  title: string;
  category: string;
  price: number;
  priceCents: number;
  currency: string;
  image?: string | null;
  fileId: ObjectId;
}

export interface OrderPaymentInfo {
  valId?: string;
  bankTranId?: string;
  cardType?: string;
  cardBrand?: string;
  storeAmount?: string;
  riskLevel?: string;
  sessionKey?: string;
  gatewayUrl?: string;
  sessionId?: string;
  paymentIntentId?: string;
  validatedAt?: Date;
  failureReason?: string;
}

export interface OrderDoc {
  _id?: ObjectId;
  buyerId: string;
  tranId: string;
  items: OrderItemSnapshot[];
  currency: string;
  totalCents: number;
  totalAmount: number;
  orderStatus: OrderStatus;
  paymentStatus: PaymentStatus;
  // Legacy documents may still say "sslcommerz"; new orders use "stripe".
  paymentProvider: "sslcommerz" | "stripe";
  payment: OrderPaymentInfo;
  cartSnapshotHash: string;
  createdAt: Date;
  updatedAt: Date;
}

interface CartItemDoc {
  userId: string;
  productId: ObjectId;
  addedAt: Date;
}

interface PublicProductDoc {
  _id: ObjectId;
  sellerId: string;
  title: string;
  category: string;
  price: number;
  discountPrice?: number | null;
  currency: string;
  image?: string | null;
  status: string;
  fileId: ObjectId;
}

const ORDER_PRODUCT_PROJECTION = {
  _id: 1,
  sellerId: 1,
  title: 1,
  category: 1,
  price: 1,
  discountPrice: 1,
  currency: 1,
  image: 1,
  fileId: 1,
} as const;

/**
 * The unit price a buyer actually pays, in integer cents.
 *
 * A `discountPrice` only counts when it is a finite number strictly between
 * zero and the regular price — anything else (missing, null, zero, or not
 * lower than `price`) falls back to the regular price. Cart subtotals, order
 * snapshots, Stripe amounts and the checkout summary all derive from this
 * single helper so the displayed sale price and the charged amount can never
 * drift apart.
 */
export function effectiveUnitPriceCents(product: {
  price: number;
  discountPrice?: number | null;
}): number {
  const discount = product.discountPrice;
  const onSale =
    typeof discount === "number" &&
    Number.isFinite(discount) &&
    discount > 0 &&
    discount < product.price;

  return Math.round((onSale ? discount : product.price) * 100);
}

export class EmptyCartError extends Error {
  constructor(message = "Your cart has no approved products to order.") {
    super(message);
    this.name = "EmptyCartError";
  }
}

export class DuplicatePendingOrderError extends Error {
  public readonly existingOrder: OrderDoc;

  constructor(
    existingOrder: OrderDoc,
    message = "A pending order already exists for these cart items."
  ) {
    super(message);
    this.name = "DuplicatePendingOrderError";
    this.existingOrder = existingOrder;
  }
}
export class MixedCurrencyError extends Error {
  constructor(message = "All products in an order must use the same currency.") {
    super(message);
    this.name = "MixedCurrencyError";
  }
}

export class PaymentSessionSaveError extends Error {
  constructor(message = "Order is no longer pending. Payment session was not saved.") {
    super(message);
    this.name = "PaymentSessionSaveError";
  }
}

let indexPromise: Promise<void> | null = null;

export function ensureOrderIndexes(): Promise<void> {
  if (!indexPromise) {
    const col = getDB().collection<OrderDoc>("order");
    indexPromise = Promise.all([
      col.createIndex({ tranId: 1 }, { unique: true, name: "unique_order_tran_id" }),
      col.createIndex({ buyerId: 1, createdAt: -1 }, { name: "order_buyer_created_at" }),
      col.createIndex(
        { buyerId: 1, cartSnapshotHash: 1 },
        {
          unique: true,
          name: "unique_pending_buyer_cart_snapshot",
          partialFilterExpression: { orderStatus: "pending" },
        }
      ),
    ])
      .then(() => undefined)
      .catch((error) => {
        indexPromise = null;
        throw error;
      });
  }
  return indexPromise;
}

function generateTranId(): string {
  const random = randomBytes(8).toString("hex").toUpperCase();
  return `PM-${Date.now()}-${random}`;
}

function computeCartSnapshotHash(
  items: Pick<OrderItemSnapshot, "productId" | "priceCents" | "currency">[]
): string {
  const canonical = items
    .map((item) => `${String(item.productId)}:${item.priceCents}:${item.currency}`)
    .sort()
    .join("|");

  return createHash("sha256").update(canonical).digest("hex");
}

function isDuplicateKeyError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === 11000
  );
}

/**
 * Strict buyer-facing serializer. Excludes internal hashes, gateway session
 * keys, file IDs, Cloudinary metadata, and any private server fields.
 */
export function serializeOrder(doc: OrderDoc) {
  return {
    _id: String(doc._id),
    tranId: doc.tranId,
    items: doc.items.map((item) => ({
      productId: String(item.productId),
      sellerId: item.sellerId,
      title: item.title,
      category: item.category,
      price: item.price,
      priceCents: item.priceCents,
      currency: item.currency,
      image: item.image ?? null,
    })),
    currency: doc.currency,
    totalCents: doc.totalCents,
    totalAmount: doc.totalAmount,
    orderStatus: doc.orderStatus,
    paymentStatus: doc.paymentStatus,
    paymentProvider: doc.paymentProvider,
    payment: {
      ...(doc.payment.valId ? { valId: doc.payment.valId } : {}),
      ...(doc.payment.bankTranId ? { bankTranId: doc.payment.bankTranId } : {}),
      ...(doc.payment.cardType ? { cardType: doc.payment.cardType } : {}),
      ...(doc.payment.cardBrand ? { cardBrand: doc.payment.cardBrand } : {}),
      ...(doc.payment.validatedAt ? { validatedAt: doc.payment.validatedAt } : {}),
      ...(doc.payment.failureReason ? { failureReason: doc.payment.failureReason } : {}),
    },
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

/**
 * Creates a pending order from the authenticated buyer's current approved cart
 * items using immutable product snapshots and integer-cents totals.
 */
export async function createOrderFromCart(buyerId: string): Promise<OrderDoc> {
  const db = getDB();
  await ensureOrderIndexes();

  const cartDocs = await db
    .collection<CartItemDoc>("cartItem")
    .find({ userId: buyerId })
    .sort({ addedAt: -1 })
    .toArray();

  if (cartDocs.length === 0) {
    throw new EmptyCartError();
  }

  const productIds = cartDocs.map((item) => item.productId);

  const approvedProducts = await db
    .collection<PublicProductDoc>("product")
    .find(
      { _id: { $in: productIds }, status: "approved" },
      { projection: ORDER_PRODUCT_PROJECTION }
    )
    .toArray();

  if (approvedProducts.length === 0) {
    throw new EmptyCartError();
  }

  const items: OrderItemSnapshot[] = approvedProducts.map((product) => {
    // Charge the advertised sale price when one is active (see helper docs).
    const priceCents = effectiveUnitPriceCents(product);
    const currency = (product.currency || "USD").trim().toUpperCase();

    if (
      !Number.isFinite(product.price) ||
      !Number.isSafeInteger(priceCents) ||
      priceCents <= 0
    ) {
      throw new Error(`Invalid product price: ${product.title}`);
    }

    return {
      productId: product._id,
      sellerId: product.sellerId,
      title: product.title,
      category: product.category,
      price: priceCents / 100,
      priceCents,
      currency,
      image: product.image ?? null,
      fileId: product.fileId,
    };
  });

  const currencies = [...new Set(items.map((item) => item.currency))];

  if (currencies.length !== 1) {
    throw new MixedCurrencyError();
  }

  const currency = currencies[0];

  const totalCents = items.reduce((sum, item) => sum + item.priceCents, 0);

  if (!Number.isSafeInteger(totalCents) || totalCents <= 0) {
    throw new Error("Order total must be a positive amount.");
  }

  const cartSnapshotHash = computeCartSnapshotHash(items);
  const orderCol = db.collection<OrderDoc>("order");

  const existingPending = await orderCol.findOne({
    buyerId,
    cartSnapshotHash,
    orderStatus: "pending",
  });

  if (existingPending) {
    throw new DuplicatePendingOrderError(existingPending);
  }

  const now = new Date();

  const orderDoc: OrderDoc = {
    buyerId,
    tranId: generateTranId(),
    items,
    currency,
    totalCents,
    totalAmount: totalCents / 100,
    orderStatus: "pending",
    paymentStatus: "pending",
    paymentProvider: "stripe",
    payment: {},
    cartSnapshotHash,
    createdAt: now,
    updatedAt: now,
  };

  try {
    const inserted = await orderCol.insertOne(orderDoc);
    return { ...orderDoc, _id: inserted.insertedId };
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      const raceExisting = await orderCol.findOne({
        buyerId,
        cartSnapshotHash,
        orderStatus: "pending",
      });

      if (raceExisting) {
        throw new DuplicatePendingOrderError(raceExisting);
      }
    }

    throw error;
  }
}

export async function saveOrderPaymentSession(
  orderId: ObjectId,
  sessionKey: string,
  gatewayUrl: string
): Promise<void> {
  const result = await getDB()
    .collection<OrderDoc>("order")
    .updateOne(
      {
        _id: orderId,
        orderStatus: "pending",
        paymentStatus: "pending",
      },
      {
        $set: {
          paymentProvider: "sslcommerz",
          "payment.sessionKey": sessionKey,
          "payment.gatewayUrl": gatewayUrl,
          updatedAt: new Date(),
        },
      }
    );

  if (result.matchedCount !== 1) {
    throw new PaymentSessionSaveError();
  }
}

/**
 * Saves the Stripe Checkout Session ID and provider on a still-pending order.
 * The guarded filter makes the write safe: a paid, failed or cancelled order
 * can never be overwritten, and a concurrent state change surfaces as
 * PaymentSessionSaveError instead of silently losing the transition.
 */
export async function saveOrderStripeCheckoutSession(
  orderId: ObjectId,
  sessionId: string
): Promise<void> {
  const result = await getDB()
    .collection<OrderDoc>("order")
    .updateOne(
      {
        _id: orderId,
        orderStatus: "pending",
        paymentStatus: "pending",
      },
      {
        $set: {
          paymentProvider: "stripe",
          "payment.sessionId": sessionId,
          updatedAt: new Date(),
        },
      }
    );

  if (result.matchedCount !== 1) {
    throw new PaymentSessionSaveError();
  }
}

export type TransitionOutcome =
  | { outcome: "marked_paid"; order: OrderDoc }
  | { outcome: "marked_failed"; order: OrderDoc }
  | { outcome: "marked_cancelled"; order: OrderDoc }
  | { outcome: "already_paid"; order: OrderDoc }
  | { outcome: "already_failed"; order: OrderDoc }
  | { outcome: "already_cancelled"; order: OrderDoc }
  | { outcome: "ignored_terminal"; order: OrderDoc }
  | { outcome: "not_found" };


export async function markOrderPaid(
  tranId: string,
  details: {
    valId?: string;
    bankTranId?: string;
    cardType?: string;
    cardBrand?: string;
    storeAmount?: string;
    riskLevel?: string;
    sessionId?: string;
    paymentIntentId?: string;
  }
): Promise<TransitionOutcome> {
  const db = getDB();
  const orderCol = db.collection<OrderDoc>("order");
  const now = new Date();

  const updated = await orderCol.findOneAndUpdate(
    {
      tranId,
      orderStatus: "pending",
      paymentStatus: "pending",
    },
    {
      $set: {
        orderStatus: "paid",
        paymentStatus: "paid",
        "payment.valId": details.valId ?? "",
        "payment.bankTranId": details.bankTranId ?? "",
        "payment.cardType": details.cardType ?? "",
        "payment.cardBrand": details.cardBrand ?? "",
        "payment.storeAmount": details.storeAmount ?? "",
        "payment.riskLevel": details.riskLevel ?? "0",
        "payment.validatedAt": now,
        ...(details.sessionId
          ? { "payment.sessionId": details.sessionId }
          : {}),
        ...(details.paymentIntentId
          ? { "payment.paymentIntentId": details.paymentIntentId }
          : {}),
        updatedAt: now,
      },
      $unset: {
        "payment.failureReason": "",
      },
    },
    { returnDocument: "after" }
  );

  if (updated) {
    const paidProductIds = updated.items.map(
      (item) => item.productId
    );

    if (paidProductIds.length > 0) {
      await db.collection<CartItemDoc>("cartItem").deleteMany({
        userId: updated.buyerId,
        productId: { $in: paidProductIds },
      });

      // The pending → paid transition happens exactly once (atomic filter),
      // so incrementing the public sales counters here cannot double-count.
      // Dashboard revenue is still derived from paid order documents, which
      // stay the source of truth even if this counter update fails.
      try {
        await db.collection("product").bulkWrite(
          updated.items.map((item) => ({
            updateOne: {
              filter: { _id: item.productId },
              update: { $inc: { totalSales: 1 } },
            },
          }))
        );
      } catch (error) {
        console.error(
          "[orders] failed to update product sales counters:",
          error instanceof Error ? error.message : "unknown error"
        );
      }
    }

    return {
      outcome: "marked_paid",
      order: updated,
    };
  }

  const existing = await orderCol.findOne({ tranId });

  if (!existing) {
    return { outcome: "not_found" };
  }

  if (existing.paymentStatus === "paid") {
    // Retry cart cleanup if an earlier cleanup attempt failed.
    const paidProductIds = existing.items.map(
      (item) => item.productId
    );

    if (paidProductIds.length > 0) {
      await db.collection<CartItemDoc>("cartItem").deleteMany({
        userId: existing.buyerId,
        productId: { $in: paidProductIds },
      });
    }

    return {
      outcome: "already_paid",
      order: existing,
    };
  }

  return {
    outcome: "ignored_terminal",
    order: existing,
  };
}


export async function markOrderFailed(
  tranId: string,
  reason: string
): Promise<TransitionOutcome> {
  const orderCol = getDB().collection<OrderDoc>("order");
  const now = new Date();

  const updated = await orderCol.findOneAndUpdate(
    {
      tranId,
      orderStatus: "pending",
      paymentStatus: "pending",
    },
    {
      $set: {
        orderStatus: "failed",
        paymentStatus: "failed",
        "payment.failureReason": reason.slice(0, 300),
        updatedAt: now,
      },
    },
    { returnDocument: "after" }
  );

  if (updated) {
    return { outcome: "marked_failed", order: updated };
  }

  const existing = await orderCol.findOne({ tranId });
  if (!existing) return { outcome: "not_found" };
  if (existing.paymentStatus === "failed") {
    return { outcome: "already_failed", order: existing };
  }
  return { outcome: "ignored_terminal", order: existing };
}

export async function markOrderCancelled(
  tranId: string,
  reason = "Payment cancelled by buyer"
): Promise<TransitionOutcome> {
  const orderCol = getDB().collection<OrderDoc>("order");
  const now = new Date();

  const updated = await orderCol.findOneAndUpdate(
    {
      tranId,
      orderStatus: "pending",
      paymentStatus: "pending",
    },
    {
      $set: {
        orderStatus: "cancelled",
        paymentStatus: "cancelled",
        "payment.failureReason": reason.slice(0, 300),
        updatedAt: now,
      },
    },
    { returnDocument: "after" }
  );

  if (updated) {
    return { outcome: "marked_cancelled", order: updated };
  }

  const existing = await orderCol.findOne({ tranId });
  if (!existing) return { outcome: "not_found" };
  if (existing.paymentStatus === "cancelled") {
    return { outcome: "already_cancelled", order: existing };
  }
  return { outcome: "ignored_terminal", order: existing };
}
