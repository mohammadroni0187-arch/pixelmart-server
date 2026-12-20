
import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDB } from "../../config/db.js";
import { authenticate } from "../../middleware/authenticate.js";
import { authorize } from "../../middleware/authorize.js";
import { OBJECT_ID_PATTERN } from "../products/products.routes.js";
import {
  createOrderFromCart,
  DuplicatePendingOrderError,
  EmptyCartError,
  MixedCurrencyError,
  ensureOrderIndexes,
  serializeOrder,
  type OrderDoc,
} from "./orders.service.js";
import cloudinary from "../../config/cloudinary.js";

const router = Router();

// Only authenticated, non-blocked buyers can create or view their own orders.
router.use(authenticate, authorize("buyer"));

function positiveInt(raw: unknown, fallback: number): number {
  if (typeof raw !== "string") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.floor(parsed);
}

// POST /api/orders — create a pending order from the buyer's approved cart items
router.post("/", async (_req, res, next) => {
  try {
    const user = res.locals.authUser;
    const order = await createOrderFromCart(user.id);

    return res.status(201).json({
      success: true,
      message: "Order created",
      order: serializeOrder(order),
    });
  } catch (error) {
    if (error instanceof EmptyCartError) {
      return res.status(400).json({
        success: false,
        message: error.message,
      });
    }

    if (error instanceof MixedCurrencyError) {
      return res.status(400).json({
        success: false,
        code: "MIXED_CURRENCY",
        message: error.message,
      });
    }

    if (error instanceof DuplicatePendingOrderError) {
      return res.status(409).json({
        success: false,
        code: "DUPLICATE_PENDING_ORDER",
        message: error.message,
        orderId: String(error.existingOrder._id),
        tranId: error.existingOrder.tranId,
        order: serializeOrder(error.existingOrder),
      });
    }

    return next(error);
  }
});

// GET /api/orders — list the authenticated buyer's own orders
router.get("/", async (req, res, next) => {
  try {
    const user = res.locals.authUser;
    const page = positiveInt(req.query.page, 1);
    const limit = Math.min(50, positiveInt(req.query.limit, 10));
    const skip = (page - 1) * limit;

    await ensureOrderIndexes();
    const orderCol = getDB().collection<OrderDoc>("order");
    const filter = { buyerId: user.id };

    const [orders, total] = await Promise.all([
      orderCol
        .find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .toArray(),
      orderCol.countDocuments(filter),
    ]);

    return res.json({
      success: true,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
      orders: orders.map(serializeOrder),
    });
  } catch (error) {
    return next(error);
  }
});

// GET /api/orders/:id — view a single order owned by the authenticated buyer
router.get("/:id", async (req, res, next) => {
  try {
    const user = res.locals.authUser;
    const { id } = req.params;

    if (!OBJECT_ID_PATTERN.test(id) || !ObjectId.isValid(id)) {
      return res.status(404).json({
        success: false,
        message: "Order not found",
      });
    }

    const order = await getDB()
      .collection<OrderDoc>("order")
      .findOne({
        _id: new ObjectId(id),
        buyerId: user.id,
      });

    if (!order) {
      return res.status(404).json({
        success: false,
        message: "Order not found",
      });
    }

    return res.json({
      success: true,
      order: serializeOrder(order),
    });
  } catch (error) {
    return next(error);
  }
});
 
// GET /api/orders/:id/items/:productId/download
// Only the buyer who paid for the product can download it.
router.get("/:id/items/:productId/download", async (req, res, next) => {
  try {
    const user = res.locals.authUser;
    const { id, productId } = req.params;

    if (
      !OBJECT_ID_PATTERN.test(id) ||
      !OBJECT_ID_PATTERN.test(productId)
    ) {
      return res.status(404).json({
        success: false,
        message: "Order or product not found",
      });
    }

    const db = getDB();

    // Verify order ownership and successful payment.
    const order = await db.collection<OrderDoc>("order").findOne({
      _id: new ObjectId(id),
      buyerId: user.id,
      orderStatus: "paid",
      paymentStatus: "paid",
    });

    if (!order) {
      return res.status(403).json({
        success: false,
        message: "Paid order not found or download access denied",
      });
    }

    // Find the requested product inside this order.
    const item = order.items.find(
      (entry) => String(entry.productId) === productId
    );

    if (!item) {
      return res.status(404).json({
        success: false,
        message: "Product not found in this order",
      });
    }

    // Find the private file and verify its seller ownership.
    const uploadedFile = await db.collection("productFile").findOne({
      _id: item.fileId,
      userId: item.sellerId,
    });

    if (
      !uploadedFile ||
      typeof uploadedFile.publicId !== "string" ||
      typeof uploadedFile.format !== "string" ||
      uploadedFile.resourceType !== "raw"
    ) {
      return res.status(404).json({
        success: false,
        message: "Product file is unavailable",
      });
    }

    // Generate a temporary authenticated download URL (5 minutes).
    const downloadUrl = cloudinary.utils.private_download_url(
      uploadedFile.publicId,
      uploadedFile.format,
      {
        resource_type: "raw",
        type: "authenticated",
        expires_at: Math.floor(Date.now() / 1000) + 300,
        attachment: uploadedFile.originalName,
      }
    );

    return res.json({
      success: true,
      downloadUrl,
      expiresIn: 300,
    });
  } catch (error) {
    next(error);
  }
});
export default router;
