import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDB } from "../../config/db.js";
import { authenticate } from "../../middleware/authenticate.js";
import { authorize } from "../../middleware/authorize.js";
import type { OrderDoc } from "../orders/orders.service.js";

/**
 * Admin payment ledger — mounted at `/api/admin/payments`.
 *
 * Read-only audit view of gateway transactions derived from paid/settled
 * order documents. Sensitive gateway data (card numbers, secrets, raw
 * webhook payloads) is never selected or returned — only the validation
 * metadata needed for support and auditing.
 */
const router = Router();

router.use(authenticate, authorize("admin"));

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
// GET /api/admin/payments — transaction ledger
//   ?search=<tranId|sessionId>&status=&page=&limit=
// ---------------------------------------------------------------------------
router.get("/", async (req, res, next) => {
  try {
    const page = clampPage(req.query.page);
    const limit = clampLimit(req.query.limit);
    const skip = (page - 1) * limit;

    const filter: Record<string, unknown> = {
      // Only orders that reached a settled state are "transactions".
      paymentStatus: { $in: ["paid", "failed", "cancelled"] },
    };

    const status = typeof req.query.status === "string" ? req.query.status : "";
    if (status) {
      if (!["paid", "failed", "cancelled"].includes(status)) {
        return res.status(400).json({
          success: false,
          message: "status must be 'paid', 'failed' or 'cancelled'.",
        });
      }
      filter.paymentStatus = status;
    }

    const search =
      typeof req.query.search === "string" ? req.query.search.trim() : "";
    if (search) {
      const safe = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      filter.$or = [
        { tranId: { $regex: safe, $options: "i" } },
        { "payment.sessionId": { $regex: safe, $options: "i" } },
        { "payment.valId": { $regex: safe, $options: "i" } },
      ];
    }

    const db = getDB();

    const [orders, total] = await Promise.all([
      db
        .collection<OrderDoc>("order")
        .find(filter, {
          projection: {
            buyerId: 1,
            tranId: 1,
            currency: 1,
            totalCents: 1,
            totalAmount: 1,
            paymentStatus: 1,
            orderStatus: 1,
            paymentProvider: 1,
            "payment.validatedAt": 1,
            "payment.sessionId": 1,
            "payment.valId": 1,
            "payment.cardType": 1,
            "payment.cardBrand": 1,
            "payment.riskLevel": 1,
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
      payments: orders.map((order) => {
        const payment = order.payment ?? {};
        return {
          transactionId:
            (typeof payment.sessionId === "string" && payment.sessionId) ||
            (typeof payment.valId === "string" && payment.valId) ||
            order.tranId,
          orderId: String(order._id),
          tranId: order.tranId,
          buyer: buyerById.get(order.buyerId) ?? {
            name: "Unknown",
            email: order.buyerId,
          },
          gateway: order.paymentProvider ?? "stripe",
          amount: order.totalAmount,
          currency: order.currency,
          paymentStatus: order.paymentStatus,
          validatedAt: payment.validatedAt ?? null,
          // Non-sensitive gateway metadata only.
          method: payment.cardBrand ?? payment.cardType ?? null,
          riskLevel: payment.riskLevel ?? null,
          createdAt: order.createdAt,
        };
      }),
    });
  } catch (error) {
    next(error);
  }
});

function toObjectId(value: unknown): ObjectId | null {
  if (value instanceof ObjectId) return value;
  if (typeof value === "string" && /^[a-fA-F0-9]{24}$/.test(value)) {
    if (ObjectId.isValid(value)) return new ObjectId(value);
  }
  return null;
}

export default router;
