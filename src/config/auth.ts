
import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { mongodbAdapter } from "@better-auth/mongo-adapter";
import { ObjectId } from "mongodb";
import { mongoClient, getDB } from "./db.js";
import { validateOptionalImageUrl } from "../lib/image.js";
import { getTrustedOrigins } from "./origins.js";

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
    // Explicit password policy (Better Auth would otherwise fall back to the
    // same defaults silently). The signup form mirrors these rules with its
    // own inline validation, but the server is authoritative: requests that
    // bypass the UI are rejected here. Length is only the baseline — the
    // `hooks.before` block below enforces the uppercase/lowercase rule and
    // returns the assignment's exact error messages, in order.
    minPasswordLength: 6,
    maxPasswordLength: 128,
  },

  /**
   * Password strength validation for `POST /api/auth/sign-up/email`.
   *
   * Runs before the sign-up endpoint's own validation, so the response always
   * carries the first failing rule in the required order:
   *   1. required  2. minimum length  3. uppercase  4. lowercase
   * The messages are byte-for-byte the ones the signup form shows, so API
   * callers that bypass the UI get identical feedback. Sign-in is untouched:
   * existing accounts keep working regardless of their stored password.
   */
  hooks: {
    before: createAuthMiddleware(async (ctx) => {
      if (ctx.path !== "/sign-up/email") return;

      const raw = (ctx.body as { password?: unknown } | undefined)?.password;
      const password = typeof raw === "string" ? raw : "";

      let message: string | null = null;
      if (!password) {
        message = "Password is required.";
      } else if (password.length < 6) {
        message = "Password must be at least 6 characters long.";
      } else if (!/[A-Z]/.test(password)) {
        message = "Password must contain at least one uppercase letter.";
      } else if (!/[a-z]/.test(password)) {
        message = "Password must contain at least one lowercase letter.";
      }

      if (message) {
        throw new APIError("BAD_REQUEST", {
          message,
          code: "INVALID_PASSWORD",
        });
      }
    }),
  },

  account: {
    accountLinking: {
      enabled: true,
      trustedProviders: ["google"],
      // Email/password sign-up does not require email verification here
      // (`requireEmailVerification: false`), so existing users have
      // `emailVerified: false`. Google is a trusted provider that verifies
      // email ownership, so linking on matching verified Google email is safe
      // and prevents `account_not_linked` while preserving user roles.
      requireLocalEmailVerified: false,
    },
  },

  /**
   * Google social login. Credentials are read from the environment and never
   * leave the server — the browser only receives Better Auth's own session
   * cookie, not the OAuth client secret.
   *
   * The redirect URI must be registered in Google Cloud Console as
   *   {BETTER_AUTH_URL}/api/auth/callback/google
   * When either variable is missing the provider is omitted entirely, so the
   * client simply hides the "Continue with Google" button instead of failing.
   */
  ...(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET
    ? {
        socialProviders: {
          google: {
            clientId: process.env.GOOGLE_CLIENT_ID,
            clientSecret: process.env.GOOGLE_CLIENT_SECRET,
            // Scope keeps the profile photo so Google users get an avatar.
            scope: ["openid", "email", "profile"],
          },
        },
      }
    : {}),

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
    /**
     * Blocks session creation for accounts an admin has blocked. This runs on
     * every sign-in path (email/password AND Google OAuth) at the database
     * layer, so a blocked account cannot obtain a fresh session even if it
     * calls Better Auth directly — independent of the Express middleware.
     *
     * Note: this only guards NEW sessions. Already-issued sessions are
     * rejected on every API request by `middleware/authenticate.ts`.
     */
    session: {
      create: {
        before: async (session) => {
          const userId = session.userId;
          if (typeof userId !== "string" || userId === "") return;

          // The MongoDB adapter stores `_id` as an ObjectId while Better Auth
          // exposes ids as strings, so match either representation.
          const filter = ObjectId.isValid(userId)
            ? { _id: { $in: [userId, new ObjectId(userId)] } }
            : { _id: userId };

          const user = await getDB()
            .collection<{ _id: ObjectId | string; isBlocked?: boolean }>("user")
            .findOne(filter, { projection: { isBlocked: 1 } });

          if (user?.isBlocked === true) {
            throw new APIError("FORBIDDEN", {
              message: "Your account has been blocked",
              code: "ACCOUNT_BLOCKED",
            });
          }
        },
      },
    },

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

  // Same origin list as the CORS middleware — configured via CLIENT_URL /
  // CLIENT_ORIGINS so production deployments work without code changes.
  trustedOrigins: getTrustedOrigins(),
});
