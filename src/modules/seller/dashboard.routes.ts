import { Router } from "express";
import { authenticate } from "../../middleware/authenticate.js";
import { authorize } from "../../middleware/authorize.js";
import {
  getSellerOverview,
  getSellerSales,
  getSellerMonthlySales,
  getSellerBestSellingProducts,
  serializeSale,
} from "./seller.service.js";

const router = Router();

// Seller dashboard + sales ledger: authenticated, non-blocked sellers only.
router.use(authenticate, authorize("seller"));

const MAX_PAGE_LIMIT = 50;
const DEFAULT_PAGE_LIMIT = 10;
const RECENT_SALES_LIMIT = 5;

function positiveInt(raw: unknown, fallback: number): number {
  if (typeof raw !== "string") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.floor(parsed);
}

// ---------------------------------------------------------------------------
// GET /api/seller/dashboard — overview stats from real product & order data
// ---------------------------------------------------------------------------
router.get("/dashboard", async (_req, res, next) => {
  try {
    const user = res.locals.authUser;
    const [salesResult, monthlySales, bestSellingProducts] = await Promise.all([
      getSellerSales(user.id),
      getSellerMonthlySales(user.id),
      getSellerBestSellingProducts(user.id),
    ]);
    const overview = await getSellerOverview(user.id, salesResult);

    return res.json({
      success: true,
      overview,
      monthlySales,
      bestSellingProducts,
      recentSales: salesResult.sales
        .slice(0, RECENT_SALES_LIMIT)
        .map(serializeSale),
    });
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// GET /api/seller/sales — paginated sales ledger with 10% / 90% breakdown
// ---------------------------------------------------------------------------
router.get("/sales", async (req, res, next) => {
  try {
    const user = res.locals.authUser;
    const page = positiveInt(req.query.page, 1);
    const limit = Math.min(
      MAX_PAGE_LIMIT,
      positiveInt(req.query.limit, DEFAULT_PAGE_LIMIT)
    );

    const { summary, sales } = await getSellerSales(user.id);
    const total = sales.length;
    const totalPages = Math.ceil(total / limit);
    const start = (page - 1) * limit;

    return res.json({
      success: true,
      summary,
      pagination: {
        total,
        page,
        limit,
        pageSize: limit,
        totalPages,
      },
      sales: sales.slice(start, start + limit).map(serializeSale),
    });
  } catch (error) {
    next(error);
  }
});

export default router;
