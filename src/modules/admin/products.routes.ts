import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDB } from "../../config/db.js";
import cloudinary from "../../config/cloudinary.js";
import { authenticate } from "../../middleware/authenticate.js";
import { authorize } from "../../middleware/authorize.js";

const router = Router();

// Only Admin can access these routes
router.use(authenticate, authorize("admin"));

const PRODUCT_STATUSES = ["pending", "approved", "rejected", "archived"] as const;

// List marketplace products by moderation status; the legacy /pending route
// remains available for existing clients.
router.get("/", async (req, res, next) => {
  try {
    const rawStatus = typeof req.query.status === "string" ? req.query.status : "pending";
    if (!(PRODUCT_STATUSES as readonly string[]).includes(rawStatus)) {
      return res.status(400).json({
        success: false,
        message: `Invalid status. Use one of: ${PRODUCT_STATUSES.join(", ")}.`,
      });
    }

    const products = await getDB()
      .collection("product")
      .find({ status: rawStatus })
      .project({ fileId: 0, reviewedBy: 0 })
      .sort({ createdAt: -1, _id: -1 })
      .toArray();

    return res.json({ success: true, status: rawStatus, total: products.length, products });
  } catch (error) {
    next(error);
  }
});

// Legacy pending queue.
router.get("/pending", async (_req, res, next) => {
  try {
    const products = await getDB()
      .collection("product")
      .find({ status: "pending" })
      .project({
        fileId: 0,
        reviewedBy: 0,
      })
      .sort({ createdAt: -1 })
      .toArray();

    res.json({
      success: true,
      total: products.length,
      products,
    });
  } catch (error) {
    next(error);
  }
});

// Archive a product without deleting its moderation or sales history.
router.patch("/:id/archive", async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid product ID" });
    }

    const result = await getDB().collection("product").updateOne(
      { _id: new ObjectId(id), status: { $in: ["pending", "approved", "rejected"] } },
      {
        $set: {
          status: "archived",
          reviewedBy: res.locals.authUser.id,
          reviewedAt: new Date(),
          updatedAt: new Date(),
        },
      }
    );
    if (result.modifiedCount !== 1) {
      return res.status(404).json({ success: false, message: "Product not found or already archived" });
    }
    return res.json({ success: true, message: "Product archived successfully" });
  } catch (error) {
    next(error);
  }
});

// Delete products that are not referenced by paid or pending orders.
router.delete("/:id", async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid product ID" });
    }

    const db = getDB();
    const productId = new ObjectId(id);
    const product = await db.collection<{ fileId?: ObjectId | string }>("product")
      .findOne({ _id: productId });
    if (!product) {
      return res.status(404).json({ success: false, message: "Product not found" });
    }

    const blockingOrder = await db.collection("order").findOne(
      {
        "items.productId": { $in: [productId, id] },
        orderStatus: { $in: ["paid", "pending"] },
      },
      { projection: { _id: 1, orderStatus: 1 } }
    );
    if (blockingOrder) {
      const paid = (blockingOrder as { orderStatus?: unknown }).orderStatus === "paid";
      return res.status(409).json({
        success: false,
        message: paid
          ? "This product has paid sales and cannot be deleted."
          : "This product is part of a pending order and cannot be deleted yet.",
      });
    }

    const rawFileId = product.fileId;
    const fileId =
      rawFileId instanceof ObjectId
        ? rawFileId
        : typeof rawFileId === "string" && ObjectId.isValid(rawFileId)
          ? new ObjectId(rawFileId)
          : null;
    const file = fileId
      ? await db.collection<{
          _id: ObjectId;
          publicId: string;
          resourceType?: string;
        }>("productFile").findOne({ _id: fileId })
      : null;

    await db.collection("product").deleteOne({ _id: productId });
    await db.collection("cartItem").deleteMany({ productId: { $in: [productId, id] } });
    await db.collection("review").deleteMany({ productId: { $in: [productId, id] } });

    if (file) {
      try {
        await cloudinary.uploader.destroy(file.publicId, {
          resource_type: file.resourceType || "raw",
          type: "authenticated",
          invalidate: true,
        });
      } catch (error) {
        console.error(
          "[admin] failed to delete Cloudinary asset for product",
          id,
          error instanceof Error ? error.message : "unknown error"
        );
      }
      await db.collection("productFile").deleteOne({ _id: file._id });
    }

    return res.json({ success: true, message: "Product deleted successfully" });
  } catch (error) {
    next(error);
  }
});

// Approve a product.
router.patch("/:id/approve", async (req, res, next) => {
  try {
    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid product ID",
      });
    }

    const db = getDB();
    const filter = {
      _id: new ObjectId(id),
      status: "pending",
    };

    const product = await db.collection("product").findOne(filter);

    if (!product) {
      return res.status(404).json({
        success: false,
        message: "Pending product not found",
      });
    }

    const result = await db.collection("product").updateOne(filter, {
      $set: {
        status: "approved",
        reviewedBy: res.locals.authUser.id,
        reviewedAt: new Date(),
        updatedAt: new Date(),
      },
    });

    if (result.modifiedCount !== 1) {
      return res.status(409).json({
        success: false,
        message: "Product status changed. Please refresh and try again.",
      });
    }

    res.json({
      success: true,
      message: "Product approved successfully",
    });
  } catch (error) {
    next(error);
  }
});

// Reject a product.
router.patch("/:id/reject", async (req, res, next) => {
  try {
    const { id } = req.params;
    const { reason } = req.body;

    if (!ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid product ID",
      });
    }

    if (
      typeof reason !== "string" ||
      reason.trim().length < 5 ||
      reason.trim().length > 500
    ) {
      return res.status(400).json({
        success: false,
        message: "Rejection reason must be 5–500 characters",
      });
    }

    const filter = {
      _id: new ObjectId(id),
      status: "pending",
    };

    const result = await getDB().collection("product").updateOne(filter, {
      $set: {
        status: "rejected",
        rejectionReason: reason.trim(),
        reviewedBy: res.locals.authUser.id,
        reviewedAt: new Date(),
        updatedAt: new Date(),
      },
    });

    if (result.modifiedCount !== 1) {
      return res.status(404).json({
        success: false,
        message: "Pending product not found",
      });
    }

    res.json({
      success: true,
      message: "Product rejected successfully",
    });
  } catch (error) {
    next(error);
  }
});

export default router;