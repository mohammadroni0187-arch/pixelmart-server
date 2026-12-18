
import { Router } from "express";
import { getDB } from "../../config/db.js";
import { authenticate } from "../../middleware/authenticate.js";

const router = Router();

router.post("/", authenticate, async (req, res) => {
  try {
    const user = res.locals.authUser;

    if (user.role !== "buyer") {
      return res.status(403).json({
        success: false,
        message: "Only buyers can apply to become sellers",
      });
    }

    const { storeName, description } = req.body;

    if (
      typeof storeName !== "string" ||
      storeName.trim().length < 3 ||
      storeName.trim().length > 50
    ) {
      return res.status(400).json({
        success: false,
        message: "Store name must be between 3 and 50 characters",
      });
    }

    if (
      typeof description !== "string" ||
      description.trim().length < 20 ||
      description.trim().length > 1000
    ) {
      return res.status(400).json({
        success: false,
        message: "Description must be between 20 and 1000 characters",
      });
    }

    const applications = getDB().collection("sellerApplication");

    await applications.createIndex(
      { userId: 1 },
      {
        unique: true,
        partialFilterExpression: { status: "pending" },
      }
    );

    const existingApplication = await applications.findOne({
      userId: user.id,
      status: "pending",
    });

    if (existingApplication) {
      return res.status(409).json({
        success: false,
        message: "You already have a pending seller application",
      });
    }

    const result = await applications.insertOne({
      userId: user.id,
      name: user.name,
      email: user.email,
      storeName: storeName.trim(),
      description: description.trim(),
      status: "pending",
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    return res.status(201).json({
      success: true,
      message: "Seller application submitted successfully",
      applicationId: result.insertedId,
      status: "pending",
    });
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === 11000
    ) {
      return res.status(409).json({
        success: false,
        message: "You already have a pending seller application",
      });
    }

    console.error("Seller application error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to submit seller application",
    });
  }
});

export default router;
