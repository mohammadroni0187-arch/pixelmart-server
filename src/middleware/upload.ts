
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
