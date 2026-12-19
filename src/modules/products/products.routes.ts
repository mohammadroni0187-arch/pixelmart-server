import { Router } from "express";
import { getDB } from "../../config/db.js";

const router = Router();

router.get("/", async (req, res, next) => {
  try {
    const search =
      typeof req.query.search === "string"
        ? req.query.search.trim()
        : "";

    const category =
      typeof req.query.category === "string"
        ? req.query.category.trim()
        : "";

    const pageNumber = Number(req.query.page) || 1;
    const limitNumber = Number(req.query.limit) || 12;

    const page = Math.max(1, pageNumber);
    const limit = Math.min(20, Math.max(1, limitNumber));
    const skip = (page - 1) * limit;

    // Only approved products are publicly visible
    const filter: Record<string, unknown> = {
      status: "approved",
    };

    if (category) {
      filter.category = category;
    }

    if (search) {
      const safeSearch = search.replace(
        /[.*+?^${}()|[\]\\]/g,
        "\\$&"
      );

      filter.$or = [
        { title: { $regex: safeSearch, $options: "i" } },
        { description: { $regex: safeSearch, $options: "i" } },
        { tags: { $regex: safeSearch, $options: "i" } },
      ];
    }

    const db = getDB();

    const [products, total] = await Promise.all([
      db
        .collection("product")
        .find(filter)
        .project({
          fileId: 0,
          reviewedBy: 0,
        })
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .toArray(),

      db.collection("product").countDocuments(filter),
    ]);

    return res.json({
      success: true,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
      products,
    });
  } catch (error) {
    next(error);
  }
});

export default router;