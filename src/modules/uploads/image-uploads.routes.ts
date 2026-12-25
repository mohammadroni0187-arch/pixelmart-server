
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

type ImageFormat = "jpg" | "png" | "webp" | "gif";

// Avatar upload rate limiter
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

  if (avatarUploadBuckets.size > 500) {
    for (const [entryKey, bucket] of avatarUploadBuckets) {
      if (bucket.resetAt <= now) {
        avatarUploadBuckets.delete(entryKey);
      }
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
      message:
        "Too many photo uploads. Please wait a few minutes and try again.",
    });
  }

  existing.count += 1;
  return next();
}

/**
 * Upload image to Cloudinary.
 */
function uploadPublicImageToCloudinary(params: {
  buffer: Buffer;
  folder: string;
  format: ImageFormat;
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
          return reject(
            new Error("Cloudinary did not return a valid image URL")
          );
        }

        resolve(url);
      }
    );

    stream.end(params.buffer);
  });
}

/**
 * Upload image to ImgBB.
 *
 * IMGBB_API_KEY must remain on the backend.
 */
async function uploadPublicImageToImgBB(params: {
  buffer: Buffer;
  format: ImageFormat;
  mimeType: AllowedImageMimeType;
}): Promise<string> {
  const apiKey = process.env.IMGBB_API_KEY;

  if (!apiKey) {
    throw new Error("IMGBB_API_KEY is missing");
  }

  const formData = new FormData();

  const imageBlob = new Blob(
    [new Uint8Array(params.buffer)],
    { type: params.mimeType }
  );

  formData.append(
    "image",
    imageBlob,
    `pixelmart-${randomUUID()}.${params.format}`
  );

  const endpoint = new URL("https://api.imgbb.com/1/upload");
  endpoint.searchParams.set("key", apiKey);

  const response = await fetch(endpoint, {
    method: "POST",
    body: formData,
    signal: AbortSignal.timeout(30_000),
  });

  if (!response.ok) {
    throw new Error(`ImgBB upload failed with status ${response.status}`);
  }

  const result = (await response.json()) as {
    success?: boolean;
    data?: {
      url?: string;
      display_url?: string;
    };
  };

  if (!result.success) {
    throw new Error("ImgBB rejected the image upload");
  }

  const url = result.data?.display_url || result.data?.url;

  if (!url || !isValidImageUrl(url)) {
    throw new Error("ImgBB did not return a valid image URL");
  }

  return url;
}

/**
 * Uploads one public image to both ImgBB and Cloudinary.
 *
 * The private downloadable product file pipeline is not affected.
 */
function createImageUploadHandler(purpose: PublicImagePurpose) {
  return async (req: Request, res: Response) => {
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

    // Verify the actual file signature.
    const detectedMime = detectImageMime(file.buffer);

    if (
      !detectedMime ||
      !(ALLOWED_IMAGE_MIME_TYPES as readonly string[]).includes(
        detectedMime
      )
    ) {
      return res.status(400).json({
        success: false,
        message:
          "Unsupported file type. Allowed image types: JPG, PNG, WEBP, GIF.",
      });
    }

    const format = mimeToImageFormat(
      detectedMime as AllowedImageMimeType
    );

    try {
      // Upload to both services.
      const [cloudinaryUrl, imgbbUrl] = await Promise.all([
        uploadPublicImageToCloudinary({
          buffer: file.buffer,
          folder: PUBLIC_IMAGE_FOLDERS[purpose],
          format,
        }),

        uploadPublicImageToImgBB({
          buffer: file.buffer,
          format,
          mimeType: detectedMime,
        }),
      ]);

      return res.status(201).json({
        success: true,
        message: "Image uploaded successfully to both services",

        // Backward compatibility with existing frontend.
        url: cloudinaryUrl,

        // Explicit URLs for both storage providers.
        cloudinaryUrl,
        imgbbUrl,

        image: {
          cloudinaryUrl,
          imgbbUrl,
        },
      });
    } catch (error) {
      console.error(
        `[uploads] ${purpose} dual image upload failed:`,
        error instanceof Error ? error.message : "unknown error"
      );

      return res.status(502).json({
        success: false,
        message:
          "Image upload failed. Please try again.",
      });
    }
  };
}

// Profile avatar upload.
// Unauthenticated to support registration before a session exists.
router.post(
  "/avatar",
  rateLimitAvatarUpload,
  uploadImage.single("image"),
  createImageUploadHandler("avatar")
);

// Product thumbnail upload.
// Seller-only.
router.post(
  "/product-thumbnail",
  authenticate,
  authorize("seller"),
  uploadImage.single("image"),
  createImageUploadHandler("thumbnail")
);

export default router;
