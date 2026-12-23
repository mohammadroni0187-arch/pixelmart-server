import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDB } from "../../config/db.js";
import { authenticate } from "../../middleware/authenticate.js";
import { authorize } from "../../middleware/authorize.js";
import {
  OBJECT_ID_PATTERN,
  PUBLIC_PRODUCT_PROJECTION,
} from "../products/products.routes.js";
import { effectiveUnitPriceCents } from "../orders/orders.service.js";

const router = Router();

// Cart access is strictly limited to authenticated, non-blocked buyers.
router.use(authenticate, authorize("buyer"));

interface CartItemDoc {
  _id?: ObjectId;
  userId: string;
  productId: ObjectId;
  addedAt: Date;
}

interface PublicProductDoc {
  _id: ObjectId;
  sellerId: string;
  title: string;
  description: string;
  price: number;
  discountPrice?: number | null;
  currency: string;
  category: string;
  image?: string | null;
  tags: string[];
  status: string;
  totalSales: number;
  averageRating: number;
  reviewCount: number;
  createdAt: Date;
  updatedAt: Date;
}

let indexPromise: Promise<string> | null = null;

function ensureCartIndexes(): Promise<string> {
  if (!indexPromise) {
    indexPromise = getDB()
      .collection<CartItemDoc>("cartItem")
      .createIndex(
        { userId: 1, productId: 1 },
        { unique: true, name: "unique_buyer_cart_product" }
      )
      .catch((error) => {
        indexPromise = null;
        throw error;
      });
  }
  return indexPromise;
}

function isValidObjectIdString(value: unknown): value is string {
  return (
    typeof value === "string" &&
    OBJECT_ID_PATTERN.test(value) &&
    ObjectId.isValid(value)
  );
}

function isDuplicateKeyError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === 11000
  );
}

// GET /api/cart — return the authenticated buyer's persisted cart & live summary
router.get("/", async (_req, res, next) => {
  try {
    const user = res.locals.authUser;
    const db = getDB();

    await ensureCartIndexes();

    const cartDocs = await db
      .collection<CartItemDoc>("cartItem")
      .find({ userId: user.id })
      .sort({ addedAt: -1, _id: -1 })
      .toArray();

    if (cartDocs.length === 0) {
      return res.json({
        success: true,
        items: [],
        unavailableItems: [],
        summary: {
          itemCount: 0,
          unavailableCount: 0,
          currency: "USD",
          subtotal: 0,
        },
      });
    }

    const productIds = cartDocs.map((doc) => doc.productId);
    const approvedProducts = await db
      .collection<PublicProductDoc>("product")
      .find(
        {
          _id: { $in: productIds },
          status: "approved",
        },
        {
          projection: PUBLIC_PRODUCT_PROJECTION,
        }
      )
      .toArray();

    const productMap = new Map<string, PublicProductDoc>(
      approvedProducts.map((product) => [String(product._id), product])
    );

    const items: Array<{
      productId: string;
      addedAt: Date;
      product: PublicProductDoc;
    }> = [];
    const unavailableItems: Array<{
      productId: string;
      addedAt: Date;
    }> = [];

    for (const doc of cartDocs) {
      const id = String(doc.productId);
      const product = productMap.get(id);

      if (product) {
        items.push({
          productId: id,
          addedAt: doc.addedAt,
          product,
        });
      } else {
        // Never expose metadata of unapproved, rejected, or removed products.
        unavailableItems.push({
          productId: id,
          addedAt: doc.addedAt,
        });
      }
    }

    // Sum in integer cents to avoid floating-point rounding drift. An active
    // sale price is what the buyer will actually be charged at checkout, so
    // the subtotal uses the same effective price as order creation.
    const subtotalCents = items.reduce(
      (sum, item) => sum + effectiveUnitPriceCents(item.product),
      0
    );

    return res.json({
      success: true,
      items,
      unavailableItems,
      summary: {
        itemCount: items.length,
        unavailableCount: unavailableItems.length,
        currency: "USD",
        subtotal: subtotalCents / 100,
      },
    });
  } catch (error) {
    next(error);
  }
});

// POST /api/cart/items — add an approved product to the buyer's cart (no duplicates)
router.post("/items", async (req, res, next) => {
  try {
    const user = res.locals.authUser;
    const rawProductId = req.body?.productId;
    const productId =
      typeof rawProductId === "string" ? rawProductId.trim() : rawProductId;

    if (!isValidObjectIdString(productId)) {
      return res.status(400).json({
        success: false,
        message: "A valid productId is required",
      });
    }

    const objectId = new ObjectId(productId);
    const db = getDB();

    const product = await db.collection<PublicProductDoc>("product").findOne(
      {
        _id: objectId,
        status: "approved",
      },
      {
        projection: PUBLIC_PRODUCT_PROJECTION,
      }
    );

    if (!product) {
      return res.status(404).json({
        success: false,
        message: "Product not found or unavailable",
      });
    }

    await ensureCartIndexes();

    const cartCollection = db.collection<CartItemDoc>("cartItem");
    const existing = await cartCollection.findOne({
      userId: user.id,
      productId: objectId,
    });

    if (existing) {
      return res.status(409).json({
        success: false,
        message: "This product is already in your cart",
      });
    }

    const addedAt = new Date();
    await cartCollection.insertOne({
      userId: user.id,
      productId: objectId,
      addedAt,
    });

    return res.status(201).json({
      success: true,
      message: "Product added to cart",
      item: {
        productId: String(objectId),
        addedAt,
        product,
      },
    });
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      return res.status(409).json({
        success: false,
        message: "This product is already in your cart",
      });
    }
    next(error);
  }
});

// DELETE /api/cart/items/:productId — remove a product from the buyer's cart
router.delete("/items/:productId", async (req, res, next) => {
  try {
    const user = res.locals.authUser;
    const { productId } = req.params;

    if (!isValidObjectIdString(productId)) {
      return res.status(400).json({
        success: false,
        message: "A valid productId is required",
      });
    }

    const result = await getDB()
      .collection<CartItemDoc>("cartItem")
      .deleteOne({
        userId: user.id,
        productId: new ObjectId(productId),
      });

    if (result.deletedCount === 0) {
      return res.status(404).json({
        success: false,
        message: "Cart item not found",
      });
    }

    return res.json({
      success: true,
      message: "Product removed from cart",
      productId,
    });
  } catch (error) {
    next(error);
  }
});

export default router;
