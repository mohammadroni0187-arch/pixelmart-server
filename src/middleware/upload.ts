import multer from "multer";

const allowedMimeTypes = [
  "application/zip",
  "application/x-zip-compressed",
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/webp",
];

const storage = multer.memoryStorage();

export const uploadProductFile = multer({
  storage,
  limits: {
    fileSize: 50 * 1024 * 1024, // 50 MB
    files: 1,
  },
  fileFilter: (_req, file, callback) => {
    if (!allowedMimeTypes.includes(file.mimetype)) {
      return callback(
        new Error("Unsupported file type. Allowed: ZIP, PDF, PNG, JPG, WEBP.")
      );
    }

    callback(null, true);
  },
});

const allowedImageMimeTypes = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
];

/**
 * Multer config for public image uploads (profile photos / product
 * thumbnails) that are uploaded to Cloudinary as public image assets.
 * Separate from `uploadProductFile`, which handles private downloadable
 * product files stored as authenticated raw assets.
 * The magic-byte check happens in the route handler after buffering.
 */
export const uploadImage = multer({
  storage,
  limits: {
    fileSize: 5 * 1024 * 1024, // 5 MB
    files: 1,
  },
  fileFilter: (_req, file, callback) => {
    if (!allowedImageMimeTypes.includes(file.mimetype)) {
      return callback(
        new Error(
          "Unsupported file type. Allowed image types: JPG, PNG, WEBP, GIF."
        )
      );
    }

    callback(null, true);
  },
});
