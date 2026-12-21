import { Router } from "express";
import { randomUUID } from "node:crypto";
import type { Request, Response, NextFunction } from "express";
import cloudinary from "../../config/cloudinary.js";
import { authenticate } from "../../middleware/authenticate.js";
import { authorize } from "../../middleware/authorize.js";
import { uploadImage } from "../../middleware/upload.js";
import {
  ALLOWED_IMAGE_MIME_TYPES,
  detectImageMime,
  isValidImageUrl,
  mimeToImageFormat,
  type AllowedImageMimeType,
} from "../../lib/image.js";

const router = Router();

const PUBLIC_IMAGE_FOLDERS = {
  avatar: "pixelmart/avatars",
  thumbnail: "pixelmart/thumbnails",
} as const;

type PublicImagePurpose = keyof typeof PUBLIC_IMAGE_FOLDERS;

// Lightweight per-IP rate limiter for the unauthenticated avatar upload route
// (used during registration before a session exists).
const AVATAR_RATE_WINDOW_MS = 15 * 60 * 1000;
const AVATAR_RATE_MAX_UPLOADS = 15;
const avatarUploadBuckets = new Map<
  string,
  { count: number; resetAt: number }
>();

function rateLimitAvatarUpload(
  req: Request,
  res: Response,
  next: NextFunction
) {
  const now = Date.now();
  const key = req.ip || req.socket.remoteAddress || "unknown";

  // Periodically prune expired entries so the map cannot grow unboundedly.
  if (avatarUploadBuckets.size > 500) {
    for (const [entryKey, bucket] of avatarUploadBuckets) {
      if (bucket.resetAt <= now) avatarUploadBuckets.delete(entryKey);
    }
  }

  const existing = avatarUploadBuckets.get(key);
  if (!existing || existing.resetAt <= now) {
    avatarUploadBuckets.set(key, {
      count: 1,
      resetAt: now + AVATAR_RATE_WINDOW_MS,
    });
    return next();
  }

  if (existing.count >= AVATAR_RATE_MAX_UPLOADS) {
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((existing.resetAt - now) / 1000)
    );
    res.setHeader("Retry-After", String(retryAfterSeconds));
    return res.status(429).json({
      success: false,
      message: "Too many photo uploads. Please wait a few minutes and try again.",
    });
  }

  existing.count += 1;
  return next();
}

function uploadPublicImageToCloudinary(params: {
  buffer: Buffer;
  folder: string;
  format: "jpg" | "png" | "webp" | "gif";
}): Promise<string> {
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder: params.folder,
        public_id: randomUUID(),
        resource_type: "image",
        type: "upload",
        format: params.format,
        allowed_formats: ["jpg", "jpeg", "png", "webp", "gif"],
        overwrite: false,
        unique_filename: true,
        invalidate: false,
      },
      (error, result) => {
        if (error) return reject(error);
        const url = result?.secure_url;
        if (!url || !isValidImageUrl(url)) {
          return reject(new Error("Cloudinary did not return a valid image URL"));
        }
        resolve(url);
      }
    );

    stream.end(params.buffer);
  });
}

/**
 * Validates and uploads a single multipart image (`image`) to Cloudinary as a
 * public image asset and returns only its `secure_url`. Never touches the
 * private `pixelmart/products` raw authenticated asset pipeline.
 */
function createImageUploadHandler(purpose: PublicImagePurpose) {
  return async (req: Request, res: Response, _next: NextFunction) => {
    const file = req.file;

    if (!file) {
      return res.status(400).json({
        success: false,
        message: "Please choose an image to upload",
      });
    }

    if (file.size <= 0) {
      return res.status(400).json({
        success: false,
        message: "The selected image is empty",
      });
    }

    // Never trust the browser-provided MIME type alone: verify magic bytes.
    const detectedMime = detectImageMime(file.buffer);
    if (
      !detectedMime ||
      !(ALLOWED_IMAGE_MIME_TYPES as readonly string[]).includes(detectedMime)
    ) {
      return res.status(400).json({
        success: false,
        message:
          "Unsupported file type. Allowed image types: JPG, PNG, WEBP, GIF.",
      });
    }

    try {
      const url = await uploadPublicImageToCloudinary({
        buffer: file.buffer,
        folder: PUBLIC_IMAGE_FOLDERS[purpose],
        format: mimeToImageFormat(detectedMime as AllowedImageMimeType),
      });

      return res.status(201).json({
        success: true,
        message: "Image uploaded successfully",
        url,
      });
    } catch (error) {
      console.error(
        `[uploads] Cloudinary ${purpose} upload failed:`,
        error instanceof Error ? error.message : "unknown error"
      );
      return res.status(502).json({
        success: false,
        message: "Could not upload image right now. Please try again.",
      });
    }
  };
}

// Profile photo uploads. Intentionally unauthenticated (with per-IP rate
// limiting) so the sign-up form can upload and preview a photo before the
// account/session exists. The same endpoint is used from the profile page.
router.post(
  "/avatar",
  rateLimitAvatarUpload,
  uploadImage.single("image"),
  createImageUploadHandler("avatar")
);

// Product thumbnails are seller-only and stored publicly in
// `pixelmart/thumbnails`, separate from private downloadable product files in
// `pixelmart/products` (resource_type: "raw", type: "authenticated").
router.post(
  "/product-thumbnail",
  authenticate,
  authorize("seller"),
  uploadImage.single("image"),
  createImageUploadHandler("thumbnail")
);

export default router;
