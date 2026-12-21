import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDB } from "../../config/db.js";
import { authenticate } from "../../middleware/authenticate.js";
import { authorize } from "../../middleware/authorize.js";

const router = Router();

// Only Admin can access these routes
router.use(authenticate, authorize("admin"));

// 1. View pending products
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

// 2. Approve a product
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

// 3. Reject a product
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