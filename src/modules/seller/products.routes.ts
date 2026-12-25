import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDB } from "../../config/db.js";
import cloudinary from "../../config/cloudinary.js";
import { authenticate } from "../../middleware/authenticate.js";
import { authorize } from "../../middleware/authorize.js";
import { requireOwnedDocument } from "../../middleware/ownership.js";
import { OBJECT_ID_PATTERN } from "../products/products.routes.js";
import { validateOptionalImageUrl } from "../../lib/image.js";
import {
  getProductSalesMap,
  serializeSellerProduct,
  SELLER_PRODUCT_STATUSES,
  type ProductFileRecord,
  type SellerProductDoc,
} from "./seller.service.js";

const router = Router();

// Every route below is restricted to authenticated, non-blocked sellers.
// The seller role is only granted when an admin approves a seller application.
router.use(authenticate, authorize("seller"));

type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };

const MAX_PRICE = 10000;
const MIN_PRICE = 0.01;
const MAX_TAGS = 10;
const MAX_PAGE_LIMIT = 50;
const DEFAULT_PAGE_LIMIT = 10;
const MAX_SEARCH_LENGTH = 100;

function fail(message: string): { ok: false; message: string } {
  return { ok: false, message };
}

function validateTitle(raw: unknown): Parsed<string> {
  if (
    typeof raw !== "string" ||
    raw.trim().length < 3 ||
    raw.trim().length > 100
  ) {
    return fail("Title must be between 3 and 100 characters");
  }
  return { ok: true, value: raw.trim() };
}

function validateDescription(raw: unknown): Parsed<string> {
  if (
    typeof raw !== "string" ||
    raw.trim().length < 20 ||
    raw.trim().length > 3000
  ) {
    return fail("Description must be between 20 and 3000 characters");
  }
  return { ok: true, value: raw.trim() };
}

function validatePrice(raw: unknown): Parsed<number> {
  if (
    typeof raw !== "number" ||
    !Number.isFinite(raw) ||
    raw < MIN_PRICE ||
    raw > MAX_PRICE
  ) {
    return fail("Price must be between $0.01 and $10,000");
  }
  return { ok: true, value: Math.round(raw * 100) / 100 };
}

function validateCategory(raw: unknown): Parsed<string> {
  if (
    typeof raw !== "string" ||
    raw.trim().length < 2 ||
    raw.trim().length > 50
  ) {
    return fail("Invalid category");
  }
  return { ok: true, value: raw.trim() };
}

/** Optional one-line summary shown on product cards. */
function validateShortDescription(raw: unknown): Parsed<string | undefined> {
  if (raw === undefined || raw === null || raw === "") {
    return { ok: true, value: undefined };
  }
  if (typeof raw !== "string" || raw.trim().length > 160) {
    return fail("Short description must be at most 160 characters");
  }
  return { ok: true, value: raw.trim() };
}

/**
 * Optional discount price. When provided it must be a valid price strictly
 * below the regular price — otherwise the "discount" would be meaningless or
 * would let a seller advertise a higher price as a sale.
 */
function validateDiscountPrice(
  raw: unknown,
  regularPrice: number
): Parsed<number | undefined> {
  if (raw === undefined || raw === null || raw === "") {
    return { ok: true, value: undefined };
  }

  const parsed = typeof raw === "string" ? Number(raw) : raw;
  if (typeof parsed !== "number" || !Number.isFinite(parsed)) {
    return fail("Discount price must be a number");
  }
  if (parsed < MIN_PRICE || parsed > MAX_PRICE) {
    return fail(`Discount price must be between $${MIN_PRICE} and $${MAX_PRICE}`);
  }

  const rounded = Math.round(parsed * 100) / 100;
  if (rounded >= regularPrice) {
    return fail("Discount price must be lower than the regular price");
  }

  return { ok: true, value: rounded };
}

function validateFileType(raw: unknown): Parsed<string | undefined> {
  if (raw === undefined || raw === null || raw === "") {
    return { ok: true, value: undefined };
  }
  if (typeof raw !== "string" || raw.trim().length > 20) {
    return fail("Invalid file type");
  }
  return { ok: true, value: raw.trim().toLowerCase() };
}

function validateFileSize(raw: unknown): Parsed<string | undefined> {
  if (raw === undefined || raw === null || raw === "") {
    return { ok: true, value: undefined };
  }
  if (typeof raw !== "string" || raw.trim().length > 30) {
    return fail("Invalid file size");
  }
  return { ok: true, value: raw.trim() };
}

/** Optional gallery of public preview image URLs (max 6). */
function validatePreviewImages(raw: unknown): Parsed<string[] | undefined> {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };

  if (!Array.isArray(raw)) return fail("previewImages must be an array");
  if (raw.length > 6) return fail("Provide at most 6 preview images");

  const urls: string[] = [];
  for (const entry of raw) {
    const result = validateOptionalImageUrl(entry);
    if (!result.ok) return fail(result.message);
    if (result.value) urls.push(result.value);
  }

  return { ok: true, value: urls };
}

function validateTags(raw: unknown): Parsed<string[]> {
  if (
    !Array.isArray(raw) ||
    raw.length > MAX_TAGS ||
    !raw.every(
      (tag) =>
        typeof tag === "string" &&
        tag.trim().length >= 2 &&
        tag.trim().length <= 30
    )
  ) {
    return fail("Provide up to 10 valid tags");
  }

  const normalized = raw.map((tag: string) => tag.trim().toLowerCase());
  return { ok: true, value: Array.from(new Set(normalized)) };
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

function positiveInt(raw: unknown, fallback: number): number {
  if (typeof raw !== "string") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.floor(parsed);
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Loads the private productFile metadata for the seller's products.
 * Returns a map keyed by fileId so list/detail responses can show the real
 * file name and size without exposing Cloudinary identifiers.
 */
async function loadFilesByIds(
  fileIds: ObjectId[]
): Promise<Map<string, ProductFileRecord>> {
  if (fileIds.length === 0) return new Map();

  const files = await getDB()
    .collection<ProductFileRecord>("productFile")
    .find({ _id: { $in: fileIds } })
    .toArray();

  return new Map(files.map((file) => [String(file._id), file]));
}

// ---------------------------------------------------------------------------
// POST /api/seller/products — submit a new product for admin approval
// ---------------------------------------------------------------------------
router.post("/", async (req, res, next) => {
  try {
    const user = res.locals.authUser;
    const {
      title,
      description,
      price,
      category,
      tags,
      uploadId,
      image,
      imageImgbb,
      shortDescription,
      discountPrice,
      fileType,
      fileSize,
      previewImages,
    } = req.body ?? {};

    const titleResult = validateTitle(title);
    if (!titleResult.ok) {
      return res.status(400).json({ success: false, message: titleResult.message });
    }

    const descriptionResult = validateDescription(description);
    if (!descriptionResult.ok) {
      return res
        .status(400)
        .json({ success: false, message: descriptionResult.message });
    }

    const priceResult = validatePrice(price);
    if (!priceResult.ok) {
      return res.status(400).json({ success: false, message: priceResult.message });
    }

    const discountResult = validateDiscountPrice(
      discountPrice,
      priceResult.value
    );
    if (!discountResult.ok) {
      return res
        .status(400)
        .json({ success: false, message: discountResult.message });
    }

    const categoryResult = validateCategory(category);
    if (!categoryResult.ok) {
      return res
        .status(400)
        .json({ success: false, message: categoryResult.message });
    }

    const shortDescriptionResult = validateShortDescription(shortDescription);
    if (!shortDescriptionResult.ok) {
      return res
        .status(400)
        .json({ success: false, message: shortDescriptionResult.message });
    }

    const fileTypeResult = validateFileType(fileType);
    if (!fileTypeResult.ok) {
      return res
        .status(400)
        .json({ success: false, message: fileTypeResult.message });
    }

    const fileSizeResult = validateFileSize(fileSize);
    if (!fileSizeResult.ok) {
      return res
        .status(400)
        .json({ success: false, message: fileSizeResult.message });
    }

    const previewResult = validatePreviewImages(previewImages);
    if (!previewResult.ok) {
      return res
        .status(400)
        .json({ success: false, message: previewResult.message });
    }

    const tagsResult = validateTags(tags);
    if (!tagsResult.ok) {
      return res.status(400).json({ success: false, message: tagsResult.message });
    }

    const imageResult = validateOptionalImageUrl(image);
    if (!imageResult.ok) {
      return res.status(400).json({ success: false, message: imageResult.message });
    }
  const imageImgbbResult = validateOptionalImageUrl(imageImgbb);

if (!imageImgbbResult.ok) {
  return res
    .status(400)
    .json({ success: false, message: imageImgbbResult.message });
}

    const uploadObjectId = toObjectId(uploadId);
    if (!uploadObjectId) {
      return res.status(400).json({
        success: false,
        message: "A valid uploadId is required",
      });
    }

    const db = getDB();

    // The uploaded file must belong to the logged-in seller.
    const uploadedFile = await db
      .collection<ProductFileRecord>("productFile")
      .findOne({
        _id: uploadObjectId,
        userId: user.id,
      });

    if (!uploadedFile) {
      return res.status(404).json({
        success: false,
        message: "Uploaded file not found or access denied",
      });
    }

    // Prevent using the same uploaded file for multiple products.
    const existingProduct = await db.collection("product").findOne({
      $or: [{ fileId: uploadedFile._id }, { fileId: String(uploadedFile._id) }],
    });

    if (existingProduct) {
      return res.status(409).json({
        success: false,
        message: "This file is already linked to a product",
      });
    }

    const now = new Date();
    const product: Omit<SellerProductDoc, "_id"> = {
      sellerId: user.id,
      title: titleResult.value,
      description: descriptionResult.value,
      price: priceResult.value,
      ...(discountResult.value !== undefined
        ? { discountPrice: discountResult.value }
        : {}),
      ...(shortDescriptionResult.value !== undefined
        ? { shortDescription: shortDescriptionResult.value }
        : {}),
      ...(fileTypeResult.value !== undefined
        ? { fileType: fileTypeResult.value }
        : {}),
      ...(fileSizeResult.value !== undefined
        ? { fileSize: fileSizeResult.value }
        : {}),
      ...(previewResult.value !== undefined
        ? { previewImages: previewResult.value }
        : {}),
      currency: "USD",
      category: categoryResult.value,
      tags: tagsResult.value,
      image: imageResult.value,
      fileId: uploadedFile._id,
      status: "pending",
      totalSales: 0,
      averageRating: 0,
      reviewCount: 0,
      createdAt: now,
      updatedAt: now,
    };

    const result = await db.collection("product").insertOne(product);

    const inserted: SellerProductDoc = {
      ...product,
      _id: result.insertedId,
    };

    return res.status(201).json({
      success: true,
      message: "Product submitted for admin approval",
      product: serializeSellerProduct(inserted, uploadedFile, undefined),
    });
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// GET /api/seller/products/mine — the seller's own products
// Supports: search, status, page, limit
// ---------------------------------------------------------------------------
router.get("/mine", async (req, res, next) => {
  try {
    const user = res.locals.authUser;
    const db = getDB();

    const search =
      typeof req.query.search === "string"
        ? req.query.search.trim().slice(0, MAX_SEARCH_LENGTH)
        : "";
    const rawStatus =
      typeof req.query.status === "string"
        ? req.query.status.trim().toLowerCase()
        : "";

    if (
      rawStatus !== "" &&
      !(SELLER_PRODUCT_STATUSES as readonly string[]).includes(rawStatus)
    ) {
      return res.status(400).json({
        success: false,
        message: `Invalid status filter. Use one of: ${SELLER_PRODUCT_STATUSES.join(", ")}.`,
      });
    }

    const page = positiveInt(req.query.page, 1);
    const limit = Math.min(
      MAX_PAGE_LIMIT,
      positiveInt(req.query.limit, DEFAULT_PAGE_LIMIT)
    );
    const skip = (page - 1) * limit;

    const filter: Record<string, unknown> = { sellerId: user.id };

    if (rawStatus) {
      filter.status = rawStatus;
    }

    if (search) {
      const safeSearch = escapeRegex(search);
      filter.$or = [
        { title: { $regex: safeSearch, $options: "i" } },
        { description: { $regex: safeSearch, $options: "i" } },
        { category: { $regex: safeSearch, $options: "i" } },
        { tags: { $regex: safeSearch, $options: "i" } },
      ];
    }

    const productCol = db.collection<SellerProductDoc>("product");

    const [products, total, productSales] = await Promise.all([
      productCol
        .find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .toArray(),
      productCol.countDocuments(filter),
      getProductSalesMap(user.id),
    ]);

    const fileIds = products
      .map((product) => toObjectId(product.fileId))
      .filter((id): id is ObjectId => id !== null);
    const filesById = await loadFilesByIds(fileIds);

    return res.json({
      success: true,
      total,
      pagination: {
        total,
        page,
        limit,
        pageSize: limit,
        totalPages: Math.ceil(total / limit),
      },
      products: products.map((product) =>
        serializeSellerProduct(
          product,
          filesById.get(String(product.fileId)) ?? null,
          productSales.get(String(product._id))
        )
      ),
    });
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// GET /api/seller/products/:id — single product owned by the seller
// ---------------------------------------------------------------------------
router.get(
  "/:id",
  requireOwnedDocument<SellerProductDoc>({
    collection: "product",
    ownerField: "sellerId",
    message: "Product not found",
  }),
  async (req, res, next) => {
    try {
      const user = res.locals.authUser;
      const product = res.locals.ownedDocument as SellerProductDoc;

      const [filesById, productSales] = await Promise.all([
        loadFilesByIds(
          product.fileId ? [toObjectId(product.fileId)].filter((id): id is ObjectId => id !== null) : []
        ),
        getProductSalesMap(user.id),
      ]);

      return res.json({
        success: true,
        product: serializeSellerProduct(
          product,
          filesById.get(String(product.fileId)) ?? null,
          productSales.get(String(product._id))
        ),
      });
    } catch (error) {
      next(error);
    }
  }
);

// ---------------------------------------------------------------------------
// PATCH /api/seller/products/:id — edit own product metadata
//
// Editing an approved or rejected product sends it back to "pending" so an
// admin re-reviews the updated content before it is publicly listed again.
// The private product file cannot be swapped on an existing product.
// ---------------------------------------------------------------------------
router.patch(
  "/:id",
  requireOwnedDocument<SellerProductDoc>({
    collection: "product",
    ownerField: "sellerId",
    message: "Product not found",
  }),
  async (req, res, next) => {
    try {
      const user = res.locals.authUser;
      // requireOwnedDocument already rejected malformed ids, so this is a
      // valid ObjectId by the time the handler runs.
      const productId = new ObjectId(String(req.params.id));
      const db = getDB();
      const productCol = db.collection<SellerProductDoc>("product");
      // Ownership is guaranteed by requireOwnedDocument above.
      const product = res.locals.ownedDocument as SellerProductDoc;

    const body = (req.body ?? {}) as Record<string, unknown>;
    const updates: Partial<
      Pick<
        SellerProductDoc,
        | "title"
        | "description"
        | "price"
        | "category"
        | "tags"
        | "image"
        | "shortDescription"
        | "discountPrice"
        | "fileType"
        | "fileSize"
        | "previewImages"
      >
    > = {};
    let providedFields = 0;

    // The regular price is needed to validate an incoming discount price, so
    // resolve it first (from the request when given, otherwise from the row).
    const priceForDiscount =
      body.price !== undefined ? Number(body.price) : product.price;

    if (body.shortDescription !== undefined) {
      const result = validateShortDescription(body.shortDescription);
      if (!result.ok) {
        return res.status(400).json({ success: false, message: result.message });
      }
      if (result.value !== undefined) updates.shortDescription = result.value;
      else updates.shortDescription = undefined;
      providedFields += 1;
    }

    if (body.discountPrice !== undefined) {
      const result = validateDiscountPrice(body.discountPrice, priceForDiscount);
      if (!result.ok) {
        return res.status(400).json({ success: false, message: result.message });
      }
      updates.discountPrice = result.value;
      providedFields += 1;
    }

    if (body.fileType !== undefined) {
      const result = validateFileType(body.fileType);
      if (!result.ok) {
        return res.status(400).json({ success: false, message: result.message });
      }
      updates.fileType = result.value;
      providedFields += 1;
    }

    if (body.fileSize !== undefined) {
      const result = validateFileSize(body.fileSize);
      if (!result.ok) {
        return res.status(400).json({ success: false, message: result.message });
      }
      updates.fileSize = result.value;
      providedFields += 1;
    }

    if (body.previewImages !== undefined) {
      const result = validatePreviewImages(body.previewImages);
      if (!result.ok) {
        return res.status(400).json({ success: false, message: result.message });
      }
      updates.previewImages = result.value;
      providedFields += 1;
    }

    if (body.title !== undefined) {
      const result = validateTitle(body.title);
      if (!result.ok) {
        return res.status(400).json({ success: false, message: result.message });
      }
      updates.title = result.value;
      providedFields += 1;
    }

    if (body.description !== undefined) {
      const result = validateDescription(body.description);
      if (!result.ok) {
        return res.status(400).json({ success: false, message: result.message });
      }
      updates.description = result.value;
      providedFields += 1;
    }

    if (body.price !== undefined) {
      const result = validatePrice(body.price);
      if (!result.ok) {
        return res.status(400).json({ success: false, message: result.message });
      }
      updates.price = result.value;
      providedFields += 1;
    }

    if (body.category !== undefined) {
      const result = validateCategory(body.category);
      if (!result.ok) {
        return res.status(400).json({ success: false, message: result.message });
      }
      updates.category = result.value;
      providedFields += 1;
    }

    if (body.tags !== undefined) {
      const result = validateTags(body.tags);
      if (!result.ok) {
        return res.status(400).json({ success: false, message: result.message });
      }
      updates.tags = result.value;
      providedFields += 1;
    }

    if (body.image !== undefined) {
      const result = validateOptionalImageUrl(body.image);
      if (!result.ok) {
        return res.status(400).json({ success: false, message: result.message });
      }
      updates.image = result.value;
      providedFields += 1;
    }

    if (providedFields === 0) {
      return res.status(400).json({
        success: false,
        message: "Provide at least one field to update",
      });
    }

    // Normalise "clear this optional field" into an explicit $unset so a
    // blank short description or discount price actually disappears.
    const unsetFields: Record<string, ""> = {};
    let clearedOptionalField = false;
    for (const key of [
      "shortDescription",
      "discountPrice",
      "fileType",
      "fileSize",
      "previewImages",
    ] as const) {
      if (key in updates && updates[key] === undefined) {
        unsetFields[key] = "";
        delete updates[key];
        // Removing a previously-published optional value IS a content change.
        if (product[key] !== undefined) clearedOptionalField = true;
      }
    }

    const currentTags = Array.isArray(product.tags) ? product.tags : [];
    const currentPreviews = Array.isArray(product.previewImages)
      ? product.previewImages
      : [];
    const nextPreviews = updates.previewImages ?? currentPreviews;

    const changed =
      clearedOptionalField ||
      (updates.title !== undefined && updates.title !== product.title) ||
      (updates.description !== undefined &&
        updates.description !== product.description) ||
      (updates.price !== undefined && updates.price !== product.price) ||
      (updates.category !== undefined && updates.category !== product.category) ||
      (updates.tags !== undefined &&
        (updates.tags.length !== currentTags.length ||
          updates.tags.some((tag, index) => tag !== currentTags[index]))) ||
      (updates.image !== undefined &&
        updates.image !== (product.image ?? null)) ||
      (updates.shortDescription !== undefined &&
        updates.shortDescription !== (product.shortDescription ?? undefined)) ||
      (updates.discountPrice !== undefined &&
        updates.discountPrice !== (product.discountPrice ?? undefined)) ||
      (updates.fileType !== undefined &&
        updates.fileType !== (product.fileType ?? undefined)) ||
      (updates.fileSize !== undefined &&
        updates.fileSize !== (product.fileSize ?? undefined)) ||
      (updates.previewImages !== undefined &&
        (nextPreviews.length !== currentPreviews.length ||
          nextPreviews.some((url, index) => url !== currentPreviews[index])));

    const setFields: Record<string, unknown> = {
      ...updates,
      updatedAt: new Date(),
    };

    if (changed) {
      // Updated content needs a fresh admin approval before going public.
      setFields.status = "pending";
    }

    // A content change also clears the previous admin decision so the row
    // returns to the pending queue for re-review.
    const $unset: Record<string, ""> = { ...unsetFields };
    if (changed) {
      $unset.rejectionReason = "";
      $unset.reviewedBy = "";
      $unset.reviewedAt = "";
    }

    const updated = await productCol.findOneAndUpdate(
      { _id: productId, sellerId: user.id },
      {
        $set: setFields,
        ...(Object.keys($unset).length > 0 ? { $unset } : {}),
      },
      { returnDocument: "after" }
    );

    if (!updated) {
      return res.status(404).json({ success: false, message: "Product not found" });
    }

    const [filesById, productSales] = await Promise.all([
      loadFilesByIds(
        updated.fileId
          ? [toObjectId(updated.fileId)].filter((id): id is ObjectId => id !== null)
          : []
      ),
      getProductSalesMap(user.id),
    ]);

    return res.json({
      success: true,
      message: changed
        ? "Product updated and submitted for admin review"
        : "No changes were made",
      product: serializeSellerProduct(
        updated,
        filesById.get(String(updated.fileId)) ?? null,
        productSales.get(String(updated._id))
      ),
    });
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// DELETE /api/seller/products/:id — remove an unsold product
//
// Products with paid sales (or pending orders) are kept so buyers retain
// access to their purchase and order history stays consistent.
// ---------------------------------------------------------------------------
router.delete(
  "/:id",
  requireOwnedDocument<SellerProductDoc>({
    collection: "product",
    ownerField: "sellerId",
    message: "Product not found",
  }),
  async (req, res, next) => {
    try {
      const user = res.locals.authUser;
      const db = getDB();
      const productCol = db.collection<SellerProductDoc>("product");
      // Ownership is guaranteed by requireOwnedDocument above.
      const product = res.locals.ownedDocument as SellerProductDoc;

    const blockingOrder = await db.collection("order").findOne(
      {
        "items.productId": { $in: [product._id, String(product._id)] },
        orderStatus: { $in: ["paid", "pending"] },
      },
      { projection: { _id: 1, orderStatus: 1 } }
    );

    if (blockingOrder) {
      const isPaid = (blockingOrder as { orderStatus?: unknown }).orderStatus === "paid";
      return res.status(409).json({
        success: false,
        message: isPaid
          ? "This product has paid sales and cannot be deleted."
          : "This product is part of a pending order and cannot be deleted yet.",
      });
    }

    const fileId = toObjectId(product.fileId);
    const productFileCol = db.collection<ProductFileRecord>("productFile");
    const file = fileId
      ? await productFileCol.findOne({ _id: fileId, userId: user.id })
      : null;

    await productCol.deleteOne({ _id: product._id, sellerId: user.id });
    await db.collection("cartItem").deleteMany({
      productId: { $in: [product._id, String(product._id)] },
    });

    if (file) {
      try {
        await cloudinary.uploader.destroy(file.publicId, {
          resource_type: file.resourceType || "raw",
          type: "authenticated",
          invalidate: true,
        });
      } catch (error) {
        // The private asset can be cleaned up by an operator if Cloudinary is
        // unreachable; it is never publicly accessible.
        console.error(
          "[seller] failed to delete Cloudinary asset for product",
          String(product._id),
          error instanceof Error ? error.message : "unknown error"
        );
      }

      await productFileCol.deleteOne({ _id: file._id });
    }

    return res.json({
      success: true,
      message: "Product deleted successfully",
      productId: String(product._id),
    });
  } catch (error) {
    next(error);
  }
});

export default router;
