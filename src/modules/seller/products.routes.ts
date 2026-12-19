
import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDB } from "../../config/db.js";
import { authenticate } from "../../middleware/authenticate.js";
import { authorize } from "../../middleware/authorize.js";

const router = Router();

// Seller creates a product
router.post("/", authenticate, authorize("seller"), async (req, res, next) => {
  try {
    const user = res.locals.authUser;

    const { title, description, price, category, tags, uploadId } = req.body;

    // Validate title
    if (
      typeof title !== "string" ||
      title.trim().length < 3 ||
      title.trim().length > 100
    ) {
      return res.status(400).json({
        success: false,
        message: "Title must be between 3 and 100 characters",
      });
    }

    // Validate description
    if (
      typeof description !== "string" ||
      description.trim().length < 20 ||
      description.trim().length > 3000
    ) {
      return res.status(400).json({
        success: false,
        message: "Description must be between 20 and 3000 characters",
      });
    }

    // Validate price in USD
    if (
      typeof price !== "number" ||
      !Number.isFinite(price) ||
      price <= 0 ||
      price > 10000
    ) {
      return res.status(400).json({
        success: false,
        message: "Price must be between $0.01 and $10,000",
      });
    }

    // Validate category
    if (
      typeof category !== "string" ||
      category.trim().length < 2 ||
      category.trim().length > 50
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid category",
      });
    }

    // Validate tags
    if (
      !Array.isArray(tags) ||
      tags.length > 10 ||
      !tags.every(
        (tag) =>
          typeof tag === "string" &&
          tag.trim().length >= 2 &&
          tag.trim().length <= 30
      )
    ) {
      return res.status(400).json({
        success: false,
        message: "Provide up to 10 valid tags",
      });
    }

    // Validate uploaded file ID
    if (typeof uploadId !== "string" || !ObjectId.isValid(uploadId)) {
      return res.status(400).json({
        success: false,
        message: "A valid uploadId is required",
      });
    }

    const db = getDB();

    // Check whether this file belongs to the logged-in seller
    const uploadedFile = await db.collection("productFile").findOne({
      _id: new ObjectId(uploadId),
      userId: user.id,
    });

    if (!uploadedFile) {
      return res.status(404).json({
        success: false,
        message: "Uploaded file not found or access denied",
      });
    }

    // Prevent using the same uploaded file for multiple products
    const existingProduct = await db.collection("product").findOne({
      fileId: uploadedFile._id,
    });

    if (existingProduct) {
      return res.status(409).json({
        success: false,
        message: "This file is already linked to a product",
      });
    }

    const product = {
      sellerId: user.id,
      title: title.trim(),
      description: description.trim(),
      price: Math.round(price * 100) / 100,
      currency: "USD",
      category: category.trim(),
      tags: tags.map((tag: string) => tag.trim().toLowerCase()),
      fileId: uploadedFile._id,
      status: "pending",
      totalSales: 0,
      averageRating: 0,
      reviewCount: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const result = await db.collection("product").insertOne(product);

    return res.status(201).json({
      success: true,
      message: "Product submitted for admin approval",
      product: {
        id: result.insertedId,
        title: product.title,
        price: product.price,
        currency: product.currency,
        status: product.status,
      },
    });
  } catch (error) {
    next(error);
  }
});

// Seller views their own products
router.get("/mine", authenticate, authorize("seller"), async (req, res, next) => {
  try {
    const user = res.locals.authUser;

    const products = await getDB()
      .collection("product")
      .find({ sellerId: user.id })
      .sort({ createdAt: -1 })
      .toArray();

    return res.json({
      success: true,
      total: products.length,
      products,
    });
  } catch (error) {
    next(error);
  }
});

export default router;
