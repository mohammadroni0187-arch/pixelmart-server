
import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import { mongodbAdapter } from "@better-auth/mongo-adapter";
import { mongoClient, getDB } from "./db.js";
import { validateOptionalImageUrl } from "../lib/image.js";

export const auth = betterAuth({
  appName: "PixelMart",

  baseURL: process.env.BETTER_AUTH_URL,
  secret: process.env.BETTER_AUTH_SECRET,

  database: mongodbAdapter(getDB(), {
    client: mongoClient,
  }),

  emailAndPassword: {
    enabled: true,
    requireEmailVerification: false,
  },

  user: {
    additionalFields: {
      role: {
        type: "string",
        required: true,
        defaultValue: "buyer",
        input: false,
      },
      isBlocked: {
        type: "boolean",
        required: true,
        defaultValue: false,
        input: false,
      },
    },
  },

  /**
   * `image` is Better Auth's built-in user field (persisted on the existing
   * user document). These hooks validate any profile photo URL supplied via
   * sign-up or update-user so non-http(s) schemes or malformed URLs can never
   * be stored, even when the auth endpoints are called directly.
   */
  databaseHooks: {
    user: {
      create: {
        before: async (user) => {
          const image = (user as { image?: unknown }).image;
          if (image === undefined || image === null) return;

          const result = validateOptionalImageUrl(image);
          if (!result.ok) {
            throw new APIError("BAD_REQUEST", {
              message: result.message,
              code: "INVALID_IMAGE_URL",
            });
          }

          return { data: { ...user, image: result.value } };
        },
      },
      update: {
        before: async (user) => {
          if (!("image" in user) || user.image === undefined) return;

          const result = validateOptionalImageUrl(
            (user as { image?: unknown }).image
          );
          if (!result.ok) {
            throw new APIError("BAD_REQUEST", {
              message: result.message,
              code: "INVALID_IMAGE_URL",
            });
          }

          return { data: { ...user, image: result.value } };
        },
      },
    },
  },

  trustedOrigins: ["http://localhost:3000"],
});
