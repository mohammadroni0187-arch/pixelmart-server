import { ObjectId } from "mongodb";
import { getDB } from "../../config/db.js";

/**
 * Seller dashboard domain helpers.
 *
 * All revenue figures are derived from paid order documents (the immutable
 * purchase records) — never from client input or fabricated counters.
 *
 * Marketplace rule:
 *   PixelMart keeps 10% of each sale as commission.
 *   The seller earns the remaining 90%.
 */
export const MARKETPLACE_COMMISSION_RATE = 0.1;
export const SELLER_EARNINGS_RATE = 0.9;

export const SELLER_PRODUCT_STATUSES = [
  "pending",
  "approved",
  "rejected",
] as const;

export type SellerProductStatus = (typeof SELLER_PRODUCT_STATUSES)[number];

export interface ProductFileRecord {
  _id: ObjectId;
  userId: string;
  publicId: string;
  resourceType: string;
  format?: string | null;
  originalName: string;
  size: number;
  createdAt: Date;
}

export interface SellerProductDoc {
  _id: ObjectId;
  sellerId: string;
  title: string;
  /** One-line summary shown on cards and meta descriptions. */
  shortDescription?: string;
  description: string;
  price: number;
  /** Optional sale price. Must be lower than `price` when present. */
  discountPrice?: number;
  currency: string;
  category: string;
  tags: string[];
  /** Optional public thumbnail URL (rendered with category-art fallback). */
  image?: string | null;
  /** Optional gallery of public preview screenshots. */
  previewImages?: string[];
  /** Digital asset type, e.g. "zip", "pdf", "fig". */
  fileType?: string;
  /** Human-readable size, e.g. "4.2 MB". */
  fileSize?: string;
  fileId: ObjectId;
  status: string;
  totalSales?: number;
  averageRating?: number;
  reviewCount?: number;
  rejectionReason?: string;
  createdAt: Date;
  updatedAt: Date;
  reviewedAt?: Date;
  reviewedBy?: string;
}

export interface SellerOrderItemDoc {
  productId: ObjectId;
  sellerId: string;
  title: string;
  category: string;
  price: number;
  priceCents: number;
  currency: string;
  fileId: ObjectId;
}

export interface SellerOrderDoc {
  _id: ObjectId;
  buyerId: string;
  tranId: string;
  items: SellerOrderItemDoc[];
  currency: string;
  totalCents: number;
  totalAmount: number;
  orderStatus: string;
  paymentStatus: string;
  paymentProvider?: string;
  payment?: {
    validatedAt?: Date;
    [key: string]: unknown;
  };
  createdAt: Date;
  updatedAt: Date;
}

export interface RevenueSplitCents {
  grossCents: number;
  commissionCents: number;
  sellerEarningsCents: number;
}

export interface ProductSalesSummary {
  units: number;
  grossCents: number;
  commissionCents: number;
  sellerEarningsCents: number;
}

export interface SellerSale {
  orderId: string;
  tranId: string;
  productId: string;
  title: string;
  category: string;
  price: number;
  priceCents: number;
  currency: string;
  grossCents: number;
  commissionCents: number;
  sellerEarningsCents: number;
  gross: number;
  commission: number;
  sellerEarnings: number;
  soldAt: Date;
  paymentProvider: string;
}

export interface SellerSalesSummary {
  totalOrders: number;
  totalSales: number;
  grossRevenueCents: number;
  commissionCents: number;
  sellerEarningsCents: number;
  grossRevenue: number;
  commission: number;
  sellerEarnings: number;
  currency: string;
}

export interface SellerOverview {
  totalProducts: number;
  approvedProducts: number;
  pendingProducts: number;
  rejectedProducts: number;
  totalSales: number;
  totalOrders: number;
  grossRevenueCents: number;
  commissionCents: number;
  sellerEarningsCents: number;
  grossRevenue: number;
  commission: number;
  sellerEarnings: number;
  commissionRate: number;
  sellerShareRate: number;
  /** Review-weighted average rating across the seller's approved products. */
  averageRating: number;
  /** Total number of reviews on the seller's approved products. */
  reviewCount: number;
  currency: string;
}

export interface SellerSalesResult {
  summary: SellerSalesSummary;
  sales: SellerSale[];
  productSales: Map<string, ProductSalesSummary>;
}

/**
 * Splits a gross amount in integer cents into the marketplace commission
 * (10%) and the seller's share (90%). Rounding happens on the commission
 * once so gross === commission + sellerEarnings always holds.
 */
export function splitRevenueCents(grossCents: number): RevenueSplitCents {
  const safeGross =
    Number.isFinite(grossCents) && grossCents > 0 ? Math.round(grossCents) : 0;
  const commissionCents = Math.round(safeGross * MARKETPLACE_COMMISSION_RATE);

  return {
    grossCents: safeGross,
    commissionCents,
    sellerEarningsCents: safeGross - commissionCents,
  };
}

function centsToAmount(cents: number): number {
  return Math.round(cents) / 100;
}

function resolveItemPriceCents(item: SellerOrderItemDoc): number {
  if (typeof item.priceCents === "number" && Number.isFinite(item.priceCents)) {
    return Math.round(item.priceCents);
  }
  if (typeof item.price === "number" && Number.isFinite(item.price)) {
    return Math.round(item.price * 100);
  }
  return 0;
}

function resolveSoldAt(order: SellerOrderDoc): Date {
  const validatedAt = order.payment?.validatedAt;
  if (validatedAt instanceof Date && !Number.isNaN(validatedAt.getTime())) {
    return validatedAt;
  }
  if (order.updatedAt instanceof Date) return order.updatedAt;
  if (order.createdAt instanceof Date) return order.createdAt;
  return new Date(0);
}

/**
 * Same fallback chain as `resolveSoldAt`, but for an aggregated row where the
 * date fields were projected to the top level instead of a `payment` object.
 */
function resolveRowSoldAt(row: {
  soldAt?: Date;
  updatedAt: Date;
  createdAt: Date;
}): Date {
  if (row.soldAt instanceof Date && !Number.isNaN(row.soldAt.getTime())) {
    return row.soldAt;
  }
  if (row.updatedAt instanceof Date) return row.updatedAt;
  if (row.createdAt instanceof Date) return row.createdAt;
  return new Date(0);
}

export interface SellerMonthlySales {
  month: string;
  units: number;
  grossRevenue: number;
  commission: number;
  sellerEarnings: number;
}

export interface BestSellingSellerProduct {
  productId: string;
  title: string;
  category: string;
  units: number;
  sellerEarnings: number;
}

function paidSellerLineItemsPipeline(sellerId: string) {
  return [
    {
      $match: {
        orderStatus: "paid",
        paymentStatus: "paid",
        "items.sellerId": sellerId,
      },
    },
    {
      $project: {
        soldAt: {
          $ifNull: ["$payment.validatedAt", { $ifNull: ["$updatedAt", "$createdAt"] }],
        },
        items: {
          $filter: {
            input: { $ifNull: ["$items", []] },
            as: "item",
            cond: { $eq: ["$$item.sellerId", sellerId] },
          },
        },
      },
    },
    { $unwind: "$items" },
    {
      $addFields: {
        priceCentsResolved: {
          $ifNull: [
            "$items.priceCents",
            { $round: [{ $multiply: [{ $ifNull: ["$items.price", 0] }, 100] }] },
          ],
        },
      },
    },
    {
      $addFields: {
        commissionCents: { $round: [{ $multiply: ["$priceCentsResolved", 0.1] }] },
      },
    },
  ] as Record<string, unknown>[];
}

/** Monthly seller totals directly aggregated from the seller's paid order lines. */
export async function getSellerMonthlySales(
  sellerId: string,
  now = new Date()
): Promise<SellerMonthlySales[]> {
  const firstMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 11, 1));
  const rows = await getDB()
    .collection<SellerOrderDoc>("order")
    .aggregate<{
      _id: string;
      units: number;
      grossCents: number;
      commissionCents: number;
    }>([
      ...paidSellerLineItemsPipeline(sellerId),
      { $match: { soldAt: { $gte: firstMonth } } },
      {
        $group: {
          _id: { $dateToString: { format: "%Y-%m", date: "$soldAt" } },
          units: { $sum: 1 },
          grossCents: { $sum: "$priceCentsResolved" },
          commissionCents: { $sum: "$commissionCents" },
        },
      },
    ])
    .toArray();
  const byMonth = new Map(rows.map((row) => [row._id, row]));

  return Array.from({ length: 12 }, (_, index) => {
    const monthDate = new Date(Date.UTC(firstMonth.getUTCFullYear(), firstMonth.getUTCMonth() + index, 1));
    const month = monthDate.toISOString().slice(0, 7);
    const row = byMonth.get(month);
    const grossCents = row?.grossCents ?? 0;
    const commissionCents = row?.commissionCents ?? 0;
    return {
      month,
      units: row?.units ?? 0,
      grossRevenue: centsToAmount(grossCents),
      commission: centsToAmount(commissionCents),
      sellerEarnings: centsToAmount(grossCents - commissionCents),
    };
  });
}

/** Top products by paid units, grouped by MongoDB from this seller's order lines. */
export async function getSellerBestSellingProducts(
  sellerId: string,
  limit = 5
): Promise<BestSellingSellerProduct[]> {
  const rows = await getDB()
    .collection<SellerOrderDoc>("order")
    .aggregate<{
      _id: ObjectId | string;
      title: string;
      category: string;
      units: number;
      sellerEarningsCents: number;
    }>([
      ...paidSellerLineItemsPipeline(sellerId),
      {
        $group: {
          _id: "$items.productId",
          title: { $first: "$items.title" },
          category: { $first: "$items.category" },
          units: { $sum: 1 },
          sellerEarningsCents: {
            $sum: { $subtract: ["$priceCentsResolved", "$commissionCents"] },
          },
        },
      },
      { $sort: { units: -1, title: 1 } },
      { $limit: limit },
    ])
    .toArray();

  return rows.map((row) => ({
    productId: String(row._id),
    title: row.title,
    category: row.category,
    units: row.units,
    sellerEarnings: centsToAmount(row.sellerEarningsCents),
  }));
}

/**
 * Loads the seller's real sales ledger.
 *
 * The heavy lifting — filtering paid orders that contain this seller's items,
 * dropping line items belonging to other sellers, de-duplicating repeated
 * snapshots of the same line, and deriving revenue totals — is done by a
 * MongoDB aggregation pipeline so the database only ships the seller's own
 * rows. The remaining JavaScript only formats those rows and splits the
 * commission; it never scans or reduces another seller's data.
 */
export async function getSellerSales(sellerId: string): Promise<SellerSalesResult> {
  const db = getDB();
  const orders = db.collection<SellerOrderDoc>("order");

  /**
   * Shared prefix of both pipelines: paid orders containing this seller's
   * items -> keep only this seller's line items -> resolve the price to
   * integer cents -> order newest-first -> drop duplicate line snapshots
   * (same order + same product counted once).
   */
  const basePipeline = [
    {
      $match: {
        orderStatus: "paid",
        paymentStatus: "paid",
        "items.sellerId": sellerId,
      },
    },
    {
      $project: {
        tranId: 1,
        paymentProvider: 1,
        createdAt: 1,
        updatedAt: 1,
        soldAt: { $ifNull: ["$payment.validatedAt", "$updatedAt"] },
        items: {
          $filter: {
            input: { $ifNull: ["$items", []] },
            as: "item",
            cond: { $eq: ["$$item.sellerId", sellerId] },
          },
        },
      },
    },
    { $unwind: "$items" },
    {
      $addFields: {
        priceCentsResolved: {
          $ifNull: [
            "$items.priceCents",
            { $round: [{ $multiply: [{ $ifNull: ["$items.price", 0] }, 100] }] },
          ],
        },
      },
    },
    { $sort: { soldAt: -1, createdAt: -1, _id: -1 } },
    {
      $group: {
        _id: { orderId: "$_id", productId: "$items.productId" },
        row: { $first: "$$ROOT" },
      },
    },
    { $replaceRoot: { newRoot: "$row" } },
  ] as Record<string, unknown>[];

  interface SellerSaleRow {
    _id: ObjectId;
    tranId: string;
    paymentProvider?: string;
    createdAt: Date;
    updatedAt: Date;
    soldAt?: Date;
    priceCentsResolved: number;
    items: SellerOrderItemDoc;
  }

  const [rows, totals] = await Promise.all([
    // allowDiskUse keeps the sort-before-group safe for very large sellers.
    orders
      .aggregate<SellerSaleRow>(basePipeline, { allowDiskUse: true })
      .toArray(),

    // Summary computed entirely inside MongoDB: distinct order count plus
    // gross revenue of this seller's line items.
    orders
      .aggregate<{ _id: null; grossCents: number; totalOrders: number }>(
        [
          ...basePipeline,
          {
            $group: {
              _id: null,
              grossCents: { $sum: "$priceCentsResolved" },
              orderIds: { $addToSet: "$_id" },
            },
          },
          {
            $project: {
              _id: 1,
              grossCents: 1,
              totalOrders: { $size: "$orderIds" },
            },
          },
        ],
        { allowDiskUse: true }
      )
      .toArray(),
  ]);

  const sales: SellerSale[] = [];
  const productSales = new Map<string, ProductSalesSummary>();
  const orderIds = new Set<string>();

  for (const row of rows) {
    const orderId = String(row._id);
    const productId = String(row.items.productId);
    const priceCents = resolveItemPriceCents({
      ...row.items,
      priceCents: row.priceCentsResolved,
    });
    const split = splitRevenueCents(priceCents);
    const currency =
      typeof row.items.currency === "string" && row.items.currency.trim() !== ""
        ? row.items.currency.trim().toUpperCase()
        : "USD";

    orderIds.add(orderId);

    sales.push({
      orderId,
      tranId: row.tranId,
      productId,
      title: row.items.title,
      category: row.items.category,
      price: centsToAmount(priceCents),
      priceCents,
      currency,
      grossCents: split.grossCents,
      commissionCents: split.commissionCents,
      sellerEarningsCents: split.sellerEarningsCents,
      gross: centsToAmount(split.grossCents),
      commission: centsToAmount(split.commissionCents),
      sellerEarnings: centsToAmount(split.sellerEarningsCents),
      soldAt: resolveRowSoldAt(row),
      paymentProvider:
        typeof row.paymentProvider === "string" ? row.paymentProvider : "stripe",
    });

    const existing = productSales.get(productId) ?? {
      units: 0,
      grossCents: 0,
      commissionCents: 0,
      sellerEarningsCents: 0,
    };
    existing.units += 1;
    existing.grossCents += split.grossCents;
    existing.commissionCents += split.commissionCents;
    existing.sellerEarningsCents += split.sellerEarningsCents;
    productSales.set(productId, existing);
  }

  // Prefer the DB-computed total; fall back to the ledger if the totals
  // pipeline returned nothing (no sales at all).
  const grossRevenueCents =
    totals[0]?.grossCents ??
    sales.reduce((sum, sale) => sum + sale.grossCents, 0);
  const totalOrders = totals[0]?.totalOrders ?? orderIds.size;

  const summaryTotal = splitRevenueCents(grossRevenueCents);
  const summary: SellerSalesSummary = {
    totalOrders,
    totalSales: sales.length,
    grossRevenueCents: summaryTotal.grossCents,
    commissionCents: summaryTotal.commissionCents,
    sellerEarningsCents: summaryTotal.sellerEarningsCents,
    grossRevenue: centsToAmount(summaryTotal.grossCents),
    commission: centsToAmount(summaryTotal.commissionCents),
    sellerEarnings: centsToAmount(summaryTotal.sellerEarningsCents),
    currency: "USD",
  };

  return { summary, sales, productSales };
}

/** Per-product sales map used by the seller product list/detail endpoints. */
export async function getProductSalesMap(
  sellerId: string
): Promise<Map<string, ProductSalesSummary>> {
  const { productSales } = await getSellerSales(sellerId);
  return productSales;
}

/**
 * Aggregates the seller's product counts (all real documents owned by the
 * seller) and paid sales revenue for the dashboard overview.
 */
export async function getSellerOverview(
  sellerId: string,
  preloadedSales?: SellerSalesResult
): Promise<SellerOverview> {
  const db = getDB();

  const [statusRows, salesResult, ratingRows] = await Promise.all([
    db
      .collection<SellerProductDoc>("product")
      .aggregate<{ _id: string; count: number }>([
        { $match: { sellerId } },
        { $group: { _id: "$status", count: { $sum: 1 } } },
      ])
      .toArray(),
    preloadedSales ?? getSellerSales(sellerId),
    // Review-weighted average rating over the seller's APPROVED products:
    // each product's averageRating is weighted by its reviewCount so a
    // product with one 5-star review cannot outweigh one with fifty ratings.
    db
      .collection<SellerProductDoc>("product")
      .aggregate<{ _id: null; totalReviews: number; ratingSum: number }>([
        { $match: { sellerId, status: "approved" } },
        {
          $group: {
            _id: null,
            totalReviews: { $sum: { $ifNull: ["$reviewCount", 0] } },
            ratingSum: {
              $sum: {
                $multiply: [
                  { $ifNull: ["$averageRating", 0] },
                  { $ifNull: ["$reviewCount", 0] },
                ],
              },
            },
          },
        },
      ])
      .toArray(),
  ]);

  let totalProducts = 0;
  let approvedProducts = 0;
  let pendingProducts = 0;
  let rejectedProducts = 0;

  for (const row of statusRows) {
    const count = typeof row.count === "number" ? row.count : 0;
    totalProducts += count;

    if (row._id === "approved") approvedProducts = count;
    else if (row._id === "pending") pendingProducts = count;
    else if (row._id === "rejected") rejectedProducts = count;
  }

  const { summary } = salesResult;
  const totalReviews = ratingRows[0]?.totalReviews ?? 0;
  const averageRating =
    totalReviews > 0
      ? Math.round(((ratingRows[0]?.ratingSum ?? 0) / totalReviews) * 10) / 10
      : 0;

  return {
    totalProducts,
    approvedProducts,
    pendingProducts,
    rejectedProducts,
    totalSales: summary.totalSales,
    totalOrders: summary.totalOrders,
    grossRevenueCents: summary.grossRevenueCents,
    commissionCents: summary.commissionCents,
    sellerEarningsCents: summary.sellerEarningsCents,
    grossRevenue: summary.grossRevenue,
    commission: summary.commission,
    sellerEarnings: summary.sellerEarnings,
    commissionRate: MARKETPLACE_COMMISSION_RATE,
    sellerShareRate: SELLER_EARNINGS_RATE,
    averageRating,
    reviewCount: totalReviews,
    currency: summary.currency,
  };
}

/**
 * Seller-facing product shape. Internal storage identifiers (fileId,
 * Cloudinary publicId, reviewedBy) are deliberately omitted.
 */
export function serializeSellerProduct(
  product: SellerProductDoc,
  file: ProductFileRecord | null,
  sales: ProductSalesSummary | undefined
) {
  const unitsSold =
    sales?.units ??
    (typeof product.totalSales === "number" ? product.totalSales : 0);
  const split = splitRevenueCents(sales?.grossCents ?? 0);

  return {
    _id: String(product._id),
    title: product.title,
    shortDescription: product.shortDescription ?? null,
    description: product.description,
    price: product.price,
    discountPrice: product.discountPrice ?? null,
    currency: product.currency || "USD",
    category: product.category,
    tags: Array.isArray(product.tags) ? product.tags : [],
    image: product.image ?? null,
    previewImages: Array.isArray(product.previewImages)
      ? product.previewImages
      : [],
    fileType: product.fileType ?? null,
    fileSize: product.fileSize ?? null,
    status: product.status,
    rejectionReason: product.rejectionReason ?? null,
    totalSales: unitsSold,
    grossRevenue: centsToAmount(split.grossCents),
    sellerEarnings: centsToAmount(split.sellerEarningsCents),
    averageRating: product.averageRating ?? 0,
    reviewCount: product.reviewCount ?? 0,
    file: file
      ? {
          name: file.originalName,
          size: file.size,
          format: file.format ?? null,
          resourceType: file.resourceType,
        }
      : null,
    createdAt: product.createdAt,
    updatedAt: product.updatedAt,
    reviewedAt: product.reviewedAt ?? null,
  };
}

export function serializeSale(sale: SellerSale) {
  return {
    orderId: sale.orderId,
    tranId: sale.tranId,
    productId: sale.productId,
    title: sale.title,
    category: sale.category,
    price: sale.price,
    priceCents: sale.priceCents,
    currency: sale.currency,
    gross: sale.gross,
    commission: sale.commission,
    sellerEarnings: sale.sellerEarnings,
    soldAt: sale.soldAt,
    paymentProvider: sale.paymentProvider,
  };
}
