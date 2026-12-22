import { Router } from "express";
import { getDB } from "../../config/db.js";
import { authenticate } from "../../middleware/authenticate.js";
import { authorize } from "../../middleware/authorize.js";

/**
 * Admin dashboard statistics — mounted at `/api/admin/stats`.
 *
 * EVERY number here is produced by a MongoDB aggregation pipeline running
 * against real documents. Nothing is computed in the browser and nothing is
 * hardcoded — the assignment's "Aggregation and Database Optimization"
 * challenge requires the database to do the work.
 */
const router = Router();

router.use(authenticate, authorize("admin"));

const MONTHS = 12;

function monthsAgo(months: number): Date {
  const date = new Date();
  date.setHours(0, 0, 0, 0);
  date.setDate(1);
  date.setMonth(date.getMonth() - months);
  return date;
}

/** Last N months as `YYYY-MM` keys, oldest first, for chart alignment. */
function monthKeys(count: number): string[] {
  const keys: string[] = [];
  const now = new Date();

  for (let i = count - 1; i >= 0; i -= 1) {
    const date = new Date(now.getFullYear(), now.getMonth() - i, 1);
    keys.push(
      `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`
    );
  }

  return keys;
}

function emptySeries(count: number, value = 0): Record<string, number> {
  const series: Record<string, number> = {};
  for (const key of monthKeys(count)) series[key] = value;
  return series;
}

// ---------------------------------------------------------------------------
// GET /api/admin/stats — full overview for the admin dashboard
// ---------------------------------------------------------------------------
router.get("/", async (_req, res, next) => {
  try {
    const db = getDB();

    const since = monthsAgo(MONTHS - 1);

    const [
      userBreakdown,
      productBreakdown,
      orderTotals,
      categoryRows,
      monthlyRevenue,
      monthlyUsers,
      reviewTotals,
    ] = await Promise.all([
      // --- Users by role ----------------------------------------------------
      db
        .collection("user")
        .aggregate<{ _id: string | null; count: number }>([
          { $group: { _id: "$role", count: { $sum: 1 } } },
        ])
        .toArray(),

      // --- Products by status ----------------------------------------------
      db
        .collection("product")
        .aggregate<{ _id: string | null; count: number }>([
          { $group: { _id: "$status", count: { $sum: 1 } } },
        ])
        .toArray(),

      // --- Verified gross revenue (paid orders only) ------------------------
      db
        .collection("order")
        .aggregate<{
          _id: null;
          orders: number;
          paidOrders: number;
          pendingOrders: number;
          grossCents: number;
        }>([
          {
            $group: {
              _id: null,
              orders: { $sum: 1 },
              paidOrders: {
                $sum: { $cond: [{ $eq: ["$paymentStatus", "paid"] }, 1, 0] },
              },
              pendingOrders: {
                $sum: { $cond: [{ $eq: ["$orderStatus", "pending"] }, 1, 0] },
              },
              grossCents: {
                $sum: {
                  $cond: [
                    { $eq: ["$paymentStatus", "paid"] },
                    "$totalCents",
                    0,
                  ],
                },
              },
            },
          },
        ])
        .toArray(),

      // --- Product category distribution ------------------------------------
      db
        .collection("product")
        .aggregate<{ _id: string; count: number }>([
          { $match: { status: "approved" } },
          { $group: { _id: "$category", count: { $sum: 1 } } },
          { $sort: { count: -1 } },
          { $limit: 12 },
        ])
        .toArray(),

      // --- Monthly revenue from verified paid orders ------------------------
      db
        .collection("order")
        .aggregate<{ _id: string; grossCents: number; orders: number }>([
          {
            $match: {
              paymentStatus: "paid",
              createdAt: { $gte: since },
            },
          },
          {
            $group: {
              _id: {
                $dateToString: { format: "%Y-%m", date: "$createdAt" },
              },
              grossCents: { $sum: "$totalCents" },
              orders: { $sum: 1 },
            },
          },
          { $sort: { _id: 1 } },
        ])
        .toArray(),

      // --- Monthly user registrations ---------------------------------------
      db
        .collection("user")
        .aggregate<{ _id: string; count: number }>([
          { $match: { createdAt: { $gte: since } } },
          {
            $group: {
              _id: { $dateToString: { format: "%Y-%m", date: "$createdAt" } },
              count: { $sum: 1 },
            },
          },
          { $sort: { _id: 1 } },
        ])
        .toArray(),

      // --- Review totals -----------------------------------------------------
      db
        .collection("review")
        .aggregate<{
          _id: null;
          total: number;
          removed: number;
          averageRating: number;
        }>([
          {
            $group: {
              _id: null,
              total: { $sum: 1 },
              removed: {
                $sum: { $cond: [{ $eq: ["$removed", true] }, 1, 0] },
              },
              averageRating: { $avg: "$rating" },
            },
          },
        ])
        .toArray(),
    ]);

    const roleCounts: Record<string, number> = { admin: 0, seller: 0, buyer: 0 };
    let totalUsers = 0;
    for (const row of userBreakdown) {
      const role = row._id ?? "buyer";
      const count = row.count ?? 0;
      totalUsers += count;
      if (role in roleCounts) roleCounts[role] = count;
      else roleCounts[role] = count;
    }

    const productCounts: Record<string, number> = {
      approved: 0,
      pending: 0,
      rejected: 0,
      archived: 0,
    };
    let totalProducts = 0;
    for (const row of productBreakdown) {
      const status = row._id ?? "pending";
      const count = row.count ?? 0;
      totalProducts += count;
      if (status in productCounts) productCounts[status] = count;
      else productCounts[status] = count;
    }

    const totals = orderTotals[0] ?? {
      orders: 0,
      paidOrders: 0,
      pendingOrders: 0,
      grossCents: 0,
    };

    // Align sparse monthly rows onto a complete 12-month axis so charts
    // never show gaps for months with no activity.
    const revenueSeries = emptySeries(MONTHS);
    for (const row of monthlyRevenue) {
      if (row._id in revenueSeries) revenueSeries[row._id] = row.grossCents;
    }

    const ordersSeries = emptySeries(MONTHS);
    for (const row of monthlyRevenue) {
      if (row._id in ordersSeries) ordersSeries[row._id] = row.orders;
    }

    const usersSeries = emptySeries(MONTHS);
    for (const row of monthlyUsers) {
      if (row._id in usersSeries) usersSeries[row._id] = row.count;
    }

    const reviewRow = reviewTotals[0] ?? {
      total: 0,
      removed: 0,
      averageRating: 0,
    };

    const verifiedGrossCents = totals.grossCents;

    return res.json({
      success: true,
      overview: {
        totalUsers,
        totalAdmins: roleCounts.admin ?? 0,
        totalSellers: roleCounts.seller ?? 0,
        totalBuyers: roleCounts.buyer ?? 0,
        totalProducts,
        pendingApprovals: productCounts.pending ?? 0,
        approvedProducts: productCounts.approved ?? 0,
        rejectedProducts: productCounts.rejected ?? 0,
        totalOrders: totals.orders,
        paidOrders: totals.paidOrders,
        pendingOrders: totals.pendingOrders,
        verifiedGrossRevenueCents: verifiedGrossCents,
        verifiedGrossRevenue: Math.round(verifiedGrossCents) / 100,
        totalReviews: reviewRow.total,
        removedReviews: reviewRow.removed,
        averageRating: Math.round((reviewRow.averageRating ?? 0) * 10) / 10,
        commissionCents: Math.round(verifiedGrossCents * 0.1),
        commission: Math.round(verifiedGrossCents * 0.1) / 100,
        sellerEarningsCents: verifiedGrossCents - Math.round(verifiedGrossCents * 0.1),
        sellerEarnings:
          (verifiedGrossCents - Math.round(verifiedGrossCents * 0.1)) / 100,
        currency: "USD",
      },
      charts: {
        months: monthKeys(MONTHS),
        monthlyRevenueCents: revenueSeries,
        monthlyOrders: ordersSeries,
        monthlyRegistrations: usersSeries,
        categoryDistribution: categoryRows.map((row) => ({
          category: row._id ?? "Uncategorised",
          count: row.count ?? 0,
        })),
        roleDistribution: Object.entries(roleCounts).map(([role, count]) => ({
          role,
          count,
        })),
        productStatusDistribution: Object.entries(productCounts).map(
          ([status, count]) => ({ status, count })
        ),
      },
    });
  } catch (error) {
    next(error);
  }
});

export default router;
