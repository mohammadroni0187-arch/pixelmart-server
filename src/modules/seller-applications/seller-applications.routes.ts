
import { Router } from "express";
import { getDB } from "../../config/db.js";
import { authenticate } from "../../middleware/authenticate.js";

const router = Router();

// ---------------------------------------------------------------------------
// GET /api/seller-applications/mine — the caller's own application status
//
// Buyers need this to render the "Become a Seller" page state (Pending /
// Approved / Rejected) and to know whether they may apply again. Scoped to the
// session identity so one applicant can never read another's application.
// ---------------------------------------------------------------------------
router.get("/mine", authenticate, async (req, res) => {
  try {
    const user = res.locals.authUser;

    const application = await getDB()
      .collection("sellerApplication")
      .find({ userId: user.id })
      .sort({ createdAt: -1, _id: -1 })
      .limit(1)
      .next();

    // A user whose role is already `seller` has been approved at some point,
    // even if their application document was archived.
    const isSeller = user.role === "seller";

    return res.json({
      success: true,
      isSeller,
      hasPendingApplication: application?.status === "pending",
      application: application
        ? {
            _id: String(application._id),
            storeName: application.storeName,
            description: application.description,
            status: application.status,
            rejectionReason: application.rejectionReason ?? null,
            createdAt: application.createdAt,
            reviewedAt: application.reviewedAt ?? null,
          }
        : null,
    });
  } catch (error) {
    console.error("Seller application status error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to load your seller application",
    });
  }
});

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

    // The unique partial index on {userId} where status:"pending" is created
    // once at startup (see src/config/indexes.ts) — not on every request.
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
