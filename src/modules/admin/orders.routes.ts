import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDB } from "../../config/db.js";
import { authenticate } from "../../middleware/authenticate.js";
import { authorize } from "../../middleware/authorize.js";
import type { OrderDoc } from "../orders/orders.service.js";

/**
 * Admin order management — mounted at `/api/admin/orders`.
 *
 * Read-only: admins can search and inspect orders but can NEVER mark an
 * unverified order as paid. Order/payment state only changes through the
 * server-side Stripe verification or the SSLCommerz validator.
 */
const router = Router();

router.use(authenticate, authorize("admin"));

const ORDER_STATUSES = ["pending", "paid", "failed", "cancelled"] as const;

function toObjectId(value: unknown): ObjectId | null {
  if (typeof value === "string" && /^[a-fA-F0-9]{24}$/.test(value)) {
    if (ObjectId.isValid(value)) return new ObjectId(value);
  }
  return null;
}

function clampPage(raw: unknown): number {
  const value = typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isFinite(value) || value < 1) return 1;
  return Math.floor(value);
}

function clampLimit(raw: unknown): number {
  const value = typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isFinite(value) || value < 1) return 20;
  return Math.min(100, Math.floor(value));
}

// ---------------------------------------------------------------------------
// GET /api/admin/orders — all orders, searchable by orderId or buyer email
//   ?search=&status=&page=&limit=
// ---------------------------------------------------------------------------
router.get("/", async (req, res, next) => {
  try {
    const page = clampPage(req.query.page);
    const limit = clampLimit(req.query.limit);
    const skip = (page - 1) * limit;

    const filter: Record<string, unknown> = {};

    const status = typeof req.query.status === "string" ? req.query.status : "";
    if (status) {
      if (!(ORDER_STATUSES as readonly string[]).includes(status)) {
        return res.status(400).json({
          success: false,
          message: `Invalid status. Use one of: ${ORDER_STATUSES.join(", ")}.`,
        });
      }
      filter.orderStatus = status;
    }

    const search =
      typeof req.query.search === "string" ? req.query.search.trim() : "";

    const db = getDB();

    // A search term may be an order id, a transaction id, or a buyer email.
    // Resolve buyer ids from email so the order query stays indexed.
    if (search) {
      const clauses: Record<string, unknown>[] = [];

      const orderId = toObjectId(search);
      if (orderId) clauses.push({ _id: orderId });

      const safe = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      clauses.push({ tranId: { $regex: safe, $options: "i" } });

      const matchingUsers = await db
        .collection<{ _id: ObjectId; email: string }>("user")
        .find(
          { email: { $regex: safe, $options: "i" } },
          { projection: { _id: 1 } }
        )
        .limit(200)
        .toArray();

      if (matchingUsers.length > 0) {
        clauses.push({
          buyerId: { $in: matchingUsers.map((user) => String(user._id)) },
        });
      }

      filter.$or = clauses;
    }

    const [orders, total] = await Promise.all([
      db
        .collection<OrderDoc>("order")
        .find(filter, {
          projection: {
            buyerId: 1,
            tranId: 1,
            items: 1,
            currency: 1,
            totalCents: 1,
            totalAmount: 1,
            orderStatus: 1,
            paymentStatus: 1,
            paymentProvider: 1,
            "payment.validatedAt": 1,
            createdAt: 1,
            updatedAt: 1,
          },
        })
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .toArray(),
      db.collection<OrderDoc>("order").countDocuments(filter),
    ]);

    // Batch-load buyer identities instead of joining per row.
    const buyerIds = Array.from(new Set(orders.map((order) => order.buyerId)));
    const buyers = await db
      .collection<{ _id: ObjectId; name: string; email: string }>("user")
      .find(
        { _id: { $in: buyerIds.map(toObjectId).filter(Boolean) } as never },
        { projection: { name: 1, email: 1 } }
      )
      .toArray();

    const buyerById = new Map(
      buyers.map((buyer) => [
        String(buyer._id),
        { name: buyer.name, email: buyer.email },
      ])
    );

    return res.json({
      success: true,
      pagination: { total, page, limit, pageSize: limit, totalPages: Math.ceil(total / limit) },
      orders: orders.map((order) => ({
        _id: String(order._id),
        tranId: order.tranId,
        buyer: buyerById.get(order.buyerId) ?? {
          name: "Unknown",
          email: order.buyerId,
        },
        items: (Array.isArray(order.items) ? order.items : []).map((item) => ({
          productId: String(item.productId),
          title: item.title,
          category: item.category,
          price: item.price,
          sellerId: item.sellerId,
        })),
        currency: order.currency,
        totalAmount: order.totalAmount,
        totalCents: order.totalCents,
        orderStatus: order.orderStatus,
        paymentStatus: order.paymentStatus,
        paymentProvider: order.paymentProvider ?? null,
        validatedAt: order.payment?.validatedAt ?? null,
        createdAt: order.createdAt,
        updatedAt: order.updatedAt,
      })),
    });
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// GET /api/admin/orders/:id — full order detail for the inspector drawer
// ---------------------------------------------------------------------------
router.get("/:id", async (req, res, next) => {
  try {
    const orderId = toObjectId(req.params.id);
    if (!orderId) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    const db = getDB();
    const order = await db
      .collection<OrderDoc>("order")
      .findOne({ _id: orderId });

    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    const buyer = await db
      .collection<{ _id: ObjectId; name: string; email: string; image?: string | null }>(
        "user"
      )
      .findOne(
        { _id: toObjectId(order.buyerId) as never },
        { projection: { name: 1, email: 1, image: 1 } }
      );

    // Strip gateway internals: expose only non-sensitive validation metadata.
    const payment = order.payment ?? {};

    return res.json({
      success: true,
      order: {
        _id: String(order._id),
        tranId: order.tranId,
        buyer: buyer
          ? {
              _id: String(buyer._id),
              name: buyer.name,
              email: buyer.email,
              image: buyer.image ?? null,
            }
          : { _id: order.buyerId, name: "Unknown", email: order.buyerId },
        items: (Array.isArray(order.items) ? order.items : []).map((item) => ({
          productId: String(item.productId),
          sellerId: item.sellerId,
          title: item.title,
          category: item.category,
          price: item.price,
          priceCents: item.priceCents,
          currency: item.currency,
          image: item.image ?? null,
        })),
        currency: order.currency,
        totalAmount: order.totalAmount,
        totalCents: order.totalCents,
        orderStatus: order.orderStatus,
        paymentStatus: order.paymentStatus,
        paymentProvider: order.paymentProvider ?? null,
        // Non-sensitive validation details only — no card data, no secrets.
        paymentValidation: {
          validatedAt: payment.validatedAt ?? null,
          gateway: order.paymentProvider ?? null,
        },
        createdAt: order.createdAt,
        updatedAt: order.updatedAt,
      },
    });
  } catch (error) {
    next(error);
  }
});

export default router;
