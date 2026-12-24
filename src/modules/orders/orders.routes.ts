
import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDB } from "../../config/db.js";
import { authenticate } from "../../middleware/authenticate.js";
import { authorize } from "../../middleware/authorize.js";
import { requireOwnedDocument } from "../../middleware/ownership.js";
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

/**
 * Local file metadata needed to authorize and sign a private download.
 * `format` is optional: raw Cloudinary uploads keep the extension inside
 * `public_id` and return no `format` field.
 */
interface DownloadableProductFile {
  _id: ObjectId;
  userId: string;
  publicId?: unknown;
  resourceType?: unknown;
  format?: unknown;
  originalName?: unknown;
}

function toObjectId(value: unknown): ObjectId | null {
  if (value instanceof ObjectId) return value;
  if (
    typeof value === "string" &&
    OBJECT_ID_PATTERN.test(value) &&
    ObjectId.isValid(value)
  ) {
    return new ObjectId(value);
  }
  return null;
}

function isCloudinaryNotFound(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const nested = (error as { error?: unknown }).error;
  if (typeof nested === "object" && nested !== null) {
    return (nested as { http_code?: unknown }).http_code === 404;
  }
  return (error as { http_code?: unknown }).http_code === 404;
}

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
        pageSize: limit,
        totalPages: Math.ceil(total / limit),
      },
      orders: orders.map(serializeOrder),
    });
  } catch (error) {
    return next(error);
  }
});

// GET /api/orders/:id — view a single order owned by the authenticated buyer
router.get(
  "/:id",
  requireOwnedDocument<OrderDoc>({
    collection: "order",
    ownerField: "buyerId",
    message: "Order not found",
  }),
  async (req, res, next) => {
    try {
      const order = res.locals.ownedDocument as OrderDoc;

      return res.json({
        success: true,
        order: serializeOrder(order),
      });
    } catch (error) {
      return next(error);
    }
  }
);
 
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

    const fileObjectId = toObjectId(item.fileId);
    const sellerId = typeof item.sellerId === "string" ? item.sellerId : "";

    if (!fileObjectId || !sellerId) {
      return res.status(404).json({
        success: false,
        message: "Product file is unavailable",
      });
    }

    // Find the private file and verify its seller ownership.
    const uploadedFile = await db
      .collection<DownloadableProductFile>("productFile")
      .findOne({
        _id: fileObjectId,
        userId: sellerId,
      });

    if (
      !uploadedFile ||
      typeof uploadedFile.publicId !== "string" ||
      uploadedFile.publicId.trim() === "" ||
      uploadedFile.resourceType !== "raw"
    ) {
      return res.status(404).json({
        success: false,
        message: "Product file is unavailable",
      });
    }

    // Raw uploads have no separate `format` field (the extension lives in
    // public_id), so only pass a real format string when one was stored.
    const format =
      typeof uploadedFile.format === "string" &&
      uploadedFile.format.trim() !== ""
        ? uploadedFile.format.trim()
        : undefined;

    // Confirm the private Cloudinary asset still exists before handing out a
    // signed URL so a deleted asset produces a clear error instead of a broken
    // browser download.
    try {
      await cloudinary.api.resource(uploadedFile.publicId, {
        resource_type: "raw",
        type: "authenticated",
      });
    } catch (error) {
      if (isCloudinaryNotFound(error)) {
        return res.status(404).json({
          success: false,
          message: "Product file is unavailable",
        });
      }
      return next(error);
    }

    const attachment =
      typeof uploadedFile.originalName === "string" &&
      uploadedFile.originalName.trim() !== ""
        ? uploadedFile.originalName.trim()
        : undefined;

    // Generate a temporary authenticated download URL (5 minutes).
    const downloadUrl = cloudinary.utils.private_download_url(
      uploadedFile.publicId,
      format ?? "",
      {
        resource_type: "raw",
        type: "authenticated",
        expires_at: Math.floor(Date.now() / 1000) + 300,
        // Runtime accepts the desired download filename here (the SDK types
        // only declare a boolean `attachment` flag).
        ...(attachment
          ? { attachment: attachment as unknown as boolean }
          : {}),
      }
    );

    // Record the download in the buyer's history so the dashboard can show
    // what was downloaded and when. Best-effort: a history write failure must
    // never break the actual download, so it is logged and swallowed.
    void db
      .collection("downloadEvent")
      .insertOne({
        userId: user.id,
        orderId: order._id,
        productId: item.productId,
        title: item.title,
        category: item.category,
        fileName: attachment ?? uploadedFile.originalName ?? null,
        downloadedAt: new Date(),
      })
      .catch((historyError) => {
        console.error(
          "[orders] failed to record download history:",
          historyError instanceof Error
            ? historyError.message
            : "unknown error"
        );
      });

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
