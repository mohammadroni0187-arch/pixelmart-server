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
  description: string;
  price: number;
  currency: string;
  category: string;
  tags: string[];
  /** Optional public thumbnail URL (rendered with category-art fallback). */
  image?: string | null;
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
 * Loads every paid order containing at least one item sold by `sellerId` and
 * builds the seller's real sales ledger plus per-product aggregates.
 */
export async function getSellerSales(sellerId: string): Promise<SellerSalesResult> {
  const orders = await getDB()
    .collection<SellerOrderDoc>("order")
    .find(
      {
        orderStatus: "paid",
        paymentStatus: "paid",
        "items.sellerId": sellerId,
      },
      {
        projection: {
          _id: 1,
          tranId: 1,
          items: 1,
          paymentProvider: 1,
          payment: 1,
          createdAt: 1,
          updatedAt: 1,
        },
      }
    )
    .sort({ "payment.validatedAt": -1, createdAt: -1, _id: -1 })
    .toArray();

  const sales: SellerSale[] = [];
  const productSales = new Map<string, ProductSalesSummary>();
  const orderIds = new Set<string>();
  const seenOrderItems = new Set<string>();

  let grossRevenueCents = 0;

  for (const order of orders) {
    if (!Array.isArray(order.items)) continue;

    for (const item of order.items) {
      if (item.sellerId !== sellerId) continue;

      const orderId = String(order._id);
      const productId = String(item.productId);
      // Guard against malformed duplicate snapshots of the same line item.
      const lineKey = `${orderId}:${productId}`;
      if (seenOrderItems.has(lineKey)) continue;
      seenOrderItems.add(lineKey);

      const priceCents = resolveItemPriceCents(item);
      const split = splitRevenueCents(priceCents);
      const currency =
        typeof item.currency === "string" && item.currency.trim() !== ""
          ? item.currency.trim().toUpperCase()
          : "USD";

      orderIds.add(orderId);
      grossRevenueCents += split.grossCents;

      sales.push({
        orderId,
        tranId: order.tranId,
        productId,
        title: item.title,
        category: item.category,
        price: centsToAmount(priceCents),
        priceCents,
        currency,
        grossCents: split.grossCents,
        commissionCents: split.commissionCents,
        sellerEarningsCents: split.sellerEarningsCents,
        gross: centsToAmount(split.grossCents),
        commission: centsToAmount(split.commissionCents),
        sellerEarnings: centsToAmount(split.sellerEarningsCents),
        soldAt: resolveSoldAt(order),
        paymentProvider:
          typeof order.paymentProvider === "string"
            ? order.paymentProvider
            : "stripe",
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
  }

  const totals = splitRevenueCents(grossRevenueCents);

  const summary: SellerSalesSummary = {
    totalOrders: orderIds.size,
    totalSales: sales.length,
    grossRevenueCents: totals.grossCents,
    commissionCents: totals.commissionCents,
    sellerEarningsCents: totals.sellerEarningsCents,
    grossRevenue: centsToAmount(totals.grossCents),
    commission: centsToAmount(totals.commissionCents),
    sellerEarnings: centsToAmount(totals.sellerEarningsCents),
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

  const [statusRows, salesResult] = await Promise.all([
    db
      .collection<SellerProductDoc>("product")
      .aggregate<{ _id: string; count: number }>([
        { $match: { sellerId } },
        { $group: { _id: "$status", count: { $sum: 1 } } },
      ])
      .toArray(),
    preloadedSales ?? getSellerSales(sellerId),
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
    description: product.description,
    price: product.price,
    currency: product.currency || "USD",
    category: product.category,
    tags: Array.isArray(product.tags) ? product.tags : [],
    image: product.image ?? null,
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
