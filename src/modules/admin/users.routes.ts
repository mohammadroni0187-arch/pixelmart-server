import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDB } from "../../config/db.js";
import { authenticate } from "../../middleware/authenticate.js";
import { authorize } from "../../middleware/authorize.js";

/**
 * Admin user management — mounted at `/api/admin/users`.
 *
 * The three stakeholder roles are the only values accepted. An admin can
 * change roles, block and unblock accounts, but two safety rails always apply:
 *   1. An admin can never demote or block their OWN account (prevents a
 *      single admin locking the platform out of administration entirely).
 *   2. The LAST remaining active admin can never be demoted or blocked.
 *
 * Blocked users are rejected by `middleware/authenticate.ts` on every
 * protected request, and by the Better Auth `session.create` hook on sign-in,
 * so blocking immediately removes all platform access.
 */
const router = Router();

router.use(authenticate, authorize("admin"));

const ROLES = ["admin", "seller", "buyer"] as const;
type UserRole = (typeof ROLES)[number];

function toObjectId(value: unknown): ObjectId | null {
  if (typeof value === "string" && /^[a-fA-F0-9]{24}$/.test(value)) {
    if (ObjectId.isValid(value)) return new ObjectId(value);
  }
  return null;
}

function clampPage(raw: unknown): number {
  const value = typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isFinite(value) || value < 1) return 1;
  return Math.floor(value);
}

function clampLimit(raw: unknown): number {
  const value = typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isFinite(value) || value < 1) return 20;
  return Math.min(100, Math.floor(value));
}

interface UserDoc {
  _id: ObjectId;
  name: string;
  email: string;
  image?: string | null;
  role: string;
  isBlocked?: boolean;
  createdAt: Date;
  updatedAt?: Date;
}

/**
 * Counts active (non-blocked) admins other than `excludeId`.
 * Used to refuse demoting or blocking the last administrator.
 */
async function countOtherActiveAdmins(excludeId: string): Promise<number> {
  const filter: Record<string, unknown> = {
    role: "admin",
    $or: [{ isBlocked: { $ne: true } }, { isBlocked: { $exists: false } }],
  };

  const excludeObjectId = toObjectId(excludeId);
  filter._id = excludeObjectId
    ? { $ne: excludeObjectId }
    : { $ne: excludeId };

  return getDB().collection<UserDoc>("user").countDocuments(filter);
}

// ---------------------------------------------------------------------------
// GET /api/admin/users — paginated user table with search + filters
//   ?search=&role=&status=&page=&limit=
// ---------------------------------------------------------------------------
router.get("/", async (req, res, next) => {
  try {
    const page = clampPage(req.query.page);
    const limit = clampLimit(req.query.limit);
    const skip = (page - 1) * limit;

    const filter: Record<string, unknown> = {};

    const role = typeof req.query.role === "string" ? req.query.role : "";
    if (role) {
      if (!(ROLES as readonly string[]).includes(role)) {
        return res.status(400).json({
          success: false,
          message: `Invalid role. Use one of: ${ROLES.join(", ")}.`,
        });
      }
      filter.role = role;
    }

    const status = typeof req.query.status === "string" ? req.query.status : "";
    if (status === "blocked") filter.isBlocked = true;
    else if (status === "active") {
      filter.$or = [
        { isBlocked: { $ne: true } },
        { isBlocked: { $exists: false } },
      ];
    } else if (status !== "") {
      return res.status(400).json({
        success: false,
        message: "status must be 'active' or 'blocked'.",
      });
    }

    const search =
      typeof req.query.search === "string" ? req.query.search.trim() : "";
    if (search) {
      const safe = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const searchClause = [
        { name: { $regex: safe, $options: "i" } },
        { email: { $regex: safe, $options: "i" } },
      ];
      // Combine with any existing $or (status filter) using $and.
      if (Array.isArray(filter.$or)) {
        filter.$and = [{ $or: filter.$or }, { $or: searchClause }];
        delete filter.$or;
      } else {
        filter.$or = searchClause;
      }
    }

    const db = getDB();

    const [users, total] = await Promise.all([
      db
        .collection<UserDoc>("user")
        .find(filter, {
          // Never return Better Auth internals or account credentials.
          projection: {
            name: 1,
            email: 1,
            image: 1,
            role: 1,
            isBlocked: 1,
            createdAt: 1,
            updatedAt: 1,
          },
        })
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .toArray(),
      db.collection<UserDoc>("user").countDocuments(filter),
    ]);

    return res.json({
      success: true,
      pagination: { total, page, limit, pageSize: limit, totalPages: Math.ceil(total / limit) },
      users: users.map((user) => ({
        _id: String(user._id),
        name: user.name,
        email: user.email,
        image: user.image ?? null,
        role: ROLES.includes(user.role as UserRole) ? user.role : "buyer",
        isBlocked: user.isBlocked === true,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt ?? null,
      })),
    });
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// PATCH /api/admin/users/:id/role — change a user's role
// ---------------------------------------------------------------------------
router.patch("/:id/role", async (req, res, next) => {
  try {
    const admin = res.locals.authUser;
    const userId = toObjectId(req.params.id);

    if (!userId) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    const { role } = req.body ?? {};
    if (typeof role !== "string" || !(ROLES as readonly string[]).includes(role)) {
      return res.status(400).json({
        success: false,
        message: `role must be one of: ${ROLES.join(", ")}.`,
      });
    }

    const db = getDB();
    const user = await db
      .collection<UserDoc>("user")
      .findOne({ _id: userId }, { projection: { role: 1, isBlocked: 1 } });

    if (!user) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    if (String(userId) === admin.id && role !== "admin") {
      return res.status(403).json({
        success: false,
        message: "You cannot change your own role.",
      });
    }

    if (user.role === "admin" && role !== "admin") {
      const others = await countOtherActiveAdmins(String(userId));
      if (others === 0) {
        return res.status(409).json({
          success: false,
          message:
            "This is the last active admin account. Promote another admin first.",
        });
      }
    }

    if (user.role === role) {
      return res.json({
        success: true,
        message: "Role unchanged",
        user: { _id: String(userId), role },
      });
    }

    await db.collection<UserDoc>("user").updateOne(
      { _id: userId },
      { $set: { role, updatedAt: new Date() } }
    );

    return res.json({
      success: true,
      message: `Role updated to ${role}`,
      user: { _id: String(userId), role },
    });
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// PATCH /api/admin/users/:id/block — revoke all platform access
// ---------------------------------------------------------------------------
router.patch("/:id/block", async (req, res, next) => {
  try {
    const admin = res.locals.authUser;
    const userId = toObjectId(req.params.id);

    if (!userId) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    if (String(userId) === admin.id) {
      return res.status(403).json({
        success: false,
        message: "You cannot block your own account.",
      });
    }

    const db = getDB();
    const user = await db
      .collection<UserDoc>("user")
      .findOne({ _id: userId }, { projection: { role: 1, isBlocked: 1 } });

    if (!user) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    if (user.role === "admin") {
      const others = await countOtherActiveAdmins(String(userId));
      if (others === 0) {
        return res.status(409).json({
          success: false,
          message:
            "This is the last active admin account and cannot be blocked.",
        });
      }
    }

    if (user.isBlocked === true) {
      return res.json({
        success: true,
        message: "User is already blocked",
        user: { _id: String(userId), isBlocked: true },
      });
    }

    await db.collection<UserDoc>("user").updateOne(
      { _id: userId },
      { $set: { isBlocked: true, updatedAt: new Date() } }
    );

    // Revoke existing sessions immediately so a blocked user loses access
    // without waiting for their current session to expire. The MongoDB adapter
    // may store `userId` as either an ObjectId or a string.
    await db.collection("session").deleteMany({
      userId: { $in: [String(userId), userId] } as never,
    });

    return res.json({
      success: true,
      message: "User blocked and all sessions revoked",
      user: { _id: String(userId), isBlocked: true },
    });
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// PATCH /api/admin/users/:id/unblock — restore access
// ---------------------------------------------------------------------------
router.patch("/:id/unblock", async (req, res, next) => {
  try {
    const userId = toObjectId(req.params.id);

    if (!userId) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    const db = getDB();
    const user = await db
      .collection<UserDoc>("user")
      .findOne({ _id: userId }, { projection: { isBlocked: 1 } });

    if (!user) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    if (user.isBlocked !== true) {
      return res.json({
        success: true,
        message: "User is already active",
        user: { _id: String(userId), isBlocked: false },
      });
    }

    await db.collection<UserDoc>("user").updateOne(
      { _id: userId },
      { $set: { isBlocked: false, updatedAt: new Date() } }
    );

    return res.json({
      success: true,
      message: "User unblocked",
      user: { _id: String(userId), isBlocked: false },
    });
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// GET /api/admin/users/:id — single user detail (no credential fields)
// ---------------------------------------------------------------------------
router.get("/:id", async (req, res, next) => {
  try {
    const userId = toObjectId(req.params.id);

    if (!userId) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    const user = await getDB()
      .collection<UserDoc>("user")
      .findOne(
        { _id: userId },
        {
          projection: {
            name: 1,
            email: 1,
            image: 1,
            role: 1,
            isBlocked: 1,
            createdAt: 1,
            updatedAt: 1,
          },
        }
      );

    if (!user) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    return res.json({
      success: true,
      user: {
        _id: String(user._id),
        name: user.name,
        email: user.email,
        image: user.image ?? null,
        role: user.role,
        isBlocked: user.isBlocked === true,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt ?? null,
      },
    });
  } catch (error) {
    next(error);
  }
});

export default router;
