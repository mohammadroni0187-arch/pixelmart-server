import type { NextFunction, Request, Response } from "express";
import type { Document } from "mongodb";
import { ObjectId } from "mongodb";
import { getDB } from "../config/db.js";

const OBJECT_ID_PATTERN = /^[a-fA-F0-9]{24}$/;

export interface OwnedDocumentOptions {
  /** Collection that holds the resource (e.g. "order", "product"). */
  collection: string;
  /** Field holding the owning user's id (e.g. "buyerId", "sellerId"). */
  ownerField: string;
  /** Route param carrying the document id. Defaults to `:id`. */
  param?: string;
  /** Message used for both "id is not an ObjectId" and "not found / not owned". */
  message?: string;
  /** Extra filter merged into the ownership query (e.g. `{ status: "approved" }`). */
  extraFilter?: Record<string, unknown>;
}

/**
 * Reusable ownership middleware (assignment challenge: "Better Auth session
 * verification with reusable role and ownership middleware").
 *
 * Runs after `authenticate`, so `res.locals.authUser` is always present.
 * Loads `:param` from `collection` filtered by BOTH the ownership field and
 * the session user's id, then stores the document on
 * `res.locals.ownedDocument` for the handler to use.
 *
 * Security properties:
 *   - a missing/foreign document and a malformed id are indistinguishable
 *     (both answer 404 with the same message), so the endpoint never leaks
 *     whether another buyer's or seller's document exists;
 *   - ownership is enforced in the MongoDB query itself, so a handler can
 *     never forget the check — it only ever receives its own document.
 */
export function requireOwnedDocument<T extends Document>(options: OwnedDocumentOptions) {
  const {
    collection,
    ownerField,
    param = "id",
    message = "Not found",
    extraFilter = {},
  } = options;

  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const user = res.locals.authUser as { id?: string } | undefined;
      if (!user?.id) {
        return res.status(401).json({
          success: false,
          message: "Authentication required",
        });
      }

      const rawId = req.params[param];
      if (
        typeof rawId !== "string" ||
        !OBJECT_ID_PATTERN.test(rawId) ||
        !ObjectId.isValid(rawId)
      ) {
        return res.status(404).json({ success: false, message });
      }

      const document = await getDB()
        .collection<T>(collection)
        .findOne({
          _id: new ObjectId(rawId),
          [ownerField]: user.id,
          ...extraFilter,
        } as never);

      if (!document) {
        return res.status(404).json({ success: false, message });
      }

      res.locals.ownedDocument = document;
      return next();
    } catch (error) {
      next(error);
    }
  };
}
