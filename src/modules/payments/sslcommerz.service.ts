
import {
  getSslcommerzConfig,
  SslcommerzNotConfiguredError,
} from "../../config/sslcommerz.js";
import type { OrderDoc } from "../orders/orders.service.js";

export interface SslcommerzInitResult {
  sessionKey: string;
  gatewayUrl: string;
}

export interface SslcommerzValidationResponse {
  status?: string;
  tran_id?: string;
  val_id?: string;
  amount?: string | number;
  store_amount?: string | number;
  currency?: string;
  currency_type?: string;
  bank_tran_id?: string;
  card_type?: string;
  card_brand?: string;
  risk_level?: string | number;
  risk_title?: string;
  failedreason?: string;
}

export type ValidationCheckResult =
  | { ok: true }
  | { ok: false; reason: string };

const REQUEST_TIMEOUT_MS = 15000;

export function parseAmountToCents(raw: unknown): number | null {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0) return null;
    return parseAmountToCents(raw.toFixed(2));
  }

  if (typeof raw !== "string") return null;

  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(raw.trim());
  if (!match) return null;

  const whole = Number(match[1]);
  const fractional = Number((match[2] ?? "").padEnd(2, "0"));

  if (!Number.isSafeInteger(whole)) return null;

  const total = whole * 100 + fractional;
  return Number.isSafeInteger(total) ? total : null;
}

function isSafeGatewayUrl(raw: unknown): raw is string {
  if (typeof raw !== "string" || !raw.trim()) return false;

  try {
    const parsed = new URL(raw);

    return (
      parsed.protocol === "https:" &&
      (parsed.hostname === "sandbox.sslcommerz.com" ||
        parsed.hostname === "securepay.sslcommerz.com") &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}

export function verifyValidationPayload(
  order: Pick<OrderDoc, "tranId" | "totalCents" | "currency">,
  validation: SslcommerzValidationResponse,
  expectedValId: string
): ValidationCheckResult {
  const status =
    typeof validation.status === "string"
      ? validation.status.trim().toUpperCase()
      : "";

  if (status !== "VALID" && status !== "VALIDATED") {
    return {
      ok: false,
      reason: "Invalid validation status",
    };
  }

  if (
    typeof validation.tran_id !== "string" ||
    validation.tran_id.trim() !== order.tranId
  ) {
    return { ok: false, reason: "Transaction ID mismatch" };
  }

  if (
    typeof validation.val_id !== "string" ||
    !validation.val_id.trim() ||
    validation.val_id.trim() !== expectedValId.trim()
  ) {
    return { ok: false, reason: "Validation ID mismatch" };
  }

  const paidCents = parseAmountToCents(validation.amount);

  if (paidCents === null || paidCents !== order.totalCents) {
    return { ok: false, reason: "Payment amount mismatch" };
  }

  const currency =
    typeof validation.currency === "string"
      ? validation.currency.trim().toUpperCase()
      : "";

  if (currency !== order.currency.trim().toUpperCase()) {
    return { ok: false, reason: "Currency mismatch" };
  }

  if (
    validation.risk_level !== undefined &&
    validation.risk_level !== null &&
    String(validation.risk_level).trim() !== "" &&
    String(validation.risk_level).trim() !== "0"
  ) {
    return {
      ok: false,
      reason: "Transaction flagged as risky by gateway",
    };
  }

  return { ok: true };
}

export async function initiateSslcommerzPayment(params: {
  order: OrderDoc;
  buyer: { name: string; email: string };
}): Promise<SslcommerzInitResult> {
  const config = getSslcommerzConfig();
  const { order, buyer } = params;

  const productSummary =
    order.items
      .map((item) => item.title)
      .join(", ")
      .slice(0, 250) || "PixelMart Digital Product";

  const categorySummary = (
    order.items[0]?.category ?? "Digital Goods"
  ).slice(0, 50);

  const form = new URLSearchParams({
    store_id: config.storeId,
    store_passwd: config.storePasswd,
    total_amount: (order.totalCents / 100).toFixed(2),
    currency: order.currency,
    tran_id: order.tranId,
    success_url: `${config.apiPublicUrl}/api/payments/sslcommerz/success`,
    fail_url: `${config.apiPublicUrl}/api/payments/sslcommerz/fail`,
    cancel_url: `${config.apiPublicUrl}/api/payments/sslcommerz/cancel`,
    ipn_url: `${config.apiPublicUrl}/api/payments/sslcommerz/ipn`,
    shipping_method: "NO",
    product_name: productSummary,
    product_category: categorySummary,
    product_profile: "non-physical-goods",
    cus_name: (buyer.name || "PixelMart Buyer").slice(0, 50),
    cus_email: buyer.email,
    cus_add1: "N/A",
    cus_city: "N/A",
    cus_postcode: "0000",
    cus_country: "Bangladesh",
    cus_phone: "N/A",
  });

  const response = await fetch(config.initUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: form,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(
      `SSLCommerz initiation request failed with status ${response.status}`
    );
  }

  const payload = (await response.json()) as {
    status?: string;
    sessionkey?: string;
    GatewayPageURL?: string;
    failedreason?: string;
  };

  const sessionKey =
    typeof payload.sessionkey === "string"
      ? payload.sessionkey.trim()
      : "";

  if (
    payload.status !== "SUCCESS" ||
    !sessionKey ||
    !isSafeGatewayUrl(payload.GatewayPageURL)
  ) {
    throw new Error(
      payload.failedreason?.trim() ||
        "SSLCommerz returned an invalid payment session."
    );
  }

  return {
    sessionKey,
    gatewayUrl: payload.GatewayPageURL,
  };
}

export async function validateSslcommerzTransaction(
  valId: string
): Promise<SslcommerzValidationResponse> {
  if (!valId.trim()) {
    throw new Error("A valid SSLCommerz validation ID is required.");
  }

  const config = getSslcommerzConfig();

  const url = new URL(config.validationUrl);
  url.searchParams.set("val_id", valId.trim());
  url.searchParams.set("store_id", config.storeId);
  url.searchParams.set("store_passwd", config.storePasswd);
  url.searchParams.set("v", "1");
  url.searchParams.set("format", "json");

  const response = await fetch(url, {
    method: "GET",
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(
      `SSLCommerz validation request failed with status ${response.status}`
    );
  }

  return (await response.json()) as SslcommerzValidationResponse;
}

export { SslcommerzNotConfiguredError };
