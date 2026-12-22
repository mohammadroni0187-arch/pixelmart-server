
import { Router } from "express";
import { ObjectId } from "mongodb";
import { mongoClient, getDB } from "../../config/db.js";
import { authenticate } from "../../middleware/authenticate.js";
import { authorize } from "../../middleware/authorize.js";

const router = Router();

router.use(authenticate, authorize("admin"));

// 1. Get all pending seller applications
router.get("/", async (_req, res, next) => {
  try {
    const applications = await getDB()
      .collection("sellerApplication")
      .find({ status: "pending" })
      .sort({ createdAt: -1 })
      .toArray();

    return res.json({
      success: true,
      total: applications.length,
      applications,
    });
  } catch (error) {
    next(error);
  }
});

// 2. Approve seller application
router.patch("/:id/approve", async (req, res, next) => {
  const { id } = req.params;

  if (!ObjectId.isValid(id)) {
    return res.status(400).json({
      success: false,
      message: "Invalid application ID",
    });
  }

  const dbSession = mongoClient.startSession();

  try {
    let approved = false;

    await dbSession.withTransaction(async () => {
      const applications = getDB().collection("sellerApplication");
      const users = getDB().collection("user");

      const application = await applications.findOne(
        {
          _id: new ObjectId(id),
          status: "pending",
        },
        { session: dbSession }
      );

      if (!application) {
        throw new Error("APPLICATION_NOT_FOUND");
      }

      // Match the applicant by their immutable user id (the application stores
      // `userId`). Email is only a fallback for legacy rows: an applicant who
      // changed their email after applying must still be promoted correctly.
      const applicantId =
        typeof application.userId === "string" &&
        ObjectId.isValid(application.userId)
          ? new ObjectId(application.userId)
          : null;

      const userUpdate = await users.updateOne(
        {
          ...(applicantId ? { _id: applicantId } : { email: application.email }),
          role: "buyer",
        },
        {
          $set: {
            role: "seller",
            updatedAt: new Date(),
          },
        },
        { session: dbSession }
      );

      if (userUpdate.matchedCount !== 1) {
        throw new Error("BUYER_NOT_FOUND");
      }

      const applicationUpdate = await applications.updateOne(
        {
          _id: new ObjectId(id),
          status: "pending",
        },
        {
          $set: {
            status: "approved",
            reviewedBy: res.locals.authUser.id,
            reviewedAt: new Date(),
            updatedAt: new Date(),
          },
        },
        { session: dbSession }
      );

      if (applicationUpdate.modifiedCount !== 1) {
        throw new Error("APPLICATION_NOT_FOUND");
      }

      approved = true;
    });

    return res.json({
      success: true,
      message: "Seller application approved successfully",
      approved,
    });
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "APPLICATION_NOT_FOUND"
    ) {
      return res.status(404).json({
        success: false,
        message: "Pending application not found",
      });
    }

    if (
      error instanceof Error &&
      error.message === "BUYER_NOT_FOUND"
    ) {
      return res.status(409).json({
        success: false,
        message: "Applicant is not an eligible buyer",
      });
    }

    next(error);
  } finally {
    await dbSession.endSession();
  }
});

// 3. Reject seller application
router.patch("/:id/reject", async (req, res, next) => {
  try {
    const { id } = req.params;
    const { reason } = req.body;

    if (!ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid application ID",
      });
    }

    if (
      typeof reason !== "string" ||
      reason.trim().length < 5 ||
      reason.trim().length > 500
    ) {
      return res.status(400).json({
        success: false,
        message: "Rejection reason must be 5 to 500 characters",
      });
    }

    const result = await getDB()
      .collection("sellerApplication")
      .updateOne(
        {
          _id: new ObjectId(id),
          status: "pending",
        },
        {
          $set: {
            status: "rejected",
            rejectionReason: reason.trim(),
            reviewedBy: res.locals.authUser.id,
            reviewedAt: new Date(),
            updatedAt: new Date(),
          },
        }
      );

    if (result.modifiedCount !== 1) {
      return res.status(404).json({
        success: false,
        message: "Pending application not found",
      });
    }

    return res.json({
      success: true,
      message: "Seller application rejected successfully",
    });
  } catch (error) {
    next(error);
  }
});

export default router;
