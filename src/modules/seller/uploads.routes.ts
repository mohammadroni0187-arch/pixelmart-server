
import { Router } from "express";
import { randomUUID } from "node:crypto";
import { extname } from "node:path";
import { getDB } from "../../config/db.js";
import cloudinary from "../../config/cloudinary.js";
import { authenticate } from "../../middleware/authenticate.js";
import { authorize } from "../../middleware/authorize.js";
import { uploadProductFile } from "../../middleware/upload.js";

const router = Router();

router.post(
  "/",
  authenticate,
  authorize("seller"),
  uploadProductFile.single("file"),
  async (req, res, next) => {
    try {
      const file = req.file;
      const user = res.locals.authUser;

      if (!file) {
        return res.status(400).json({
          success: false,
          message: "Please upload a file",
        });
      }

      const extension = extname(file.originalname).toLowerCase();
      const publicId = `${randomUUID()}${extension}`;

      const result = await new Promise<{
        public_id: string;
        resource_type: string;
        format: string;
        bytes: number;
      }>((resolve, reject) => {
        const stream = cloudinary.uploader.upload_stream(
          {
            folder: "pixelmart/products",
            public_id: publicId,
            resource_type: "raw",
            type: "authenticated",
            overwrite: false,
          },
          (error, result) => {
            if (error) return reject(error);
            if (!result) return reject(new Error("Cloudinary upload failed"));
            resolve(result);
          }
        );

        stream.end(file.buffer);
      });

      const uploadRecord = {
        userId: user.id,
        publicId: result.public_id,
        resourceType: result.resource_type,
        // Cloudinary raw uploads keep the extension in `public_id` and return
        // no `format` field. Fall back to the file extension so the stored
        // record is explicit (and null only when the file has no extension).
        format:
          typeof result.format === "string" && result.format.trim() !== ""
            ? result.format.trim()
            : extension.replace(/^\./, "") || null,
        originalName: file.originalname,
        size: result.bytes,
        createdAt: new Date(),
      };

      const savedUpload = await getDB()
        .collection("productFile")
        .insertOne(uploadRecord);

      return res.status(201).json({
        success: true,
        message: "Product file uploaded successfully",
        uploadId: savedUpload.insertedId,
        fileName: file.originalname,
        size: result.bytes,
      });
    } catch (error) {
      next(error);
    }
  }
);

export default router;
