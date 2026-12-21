
import { ObjectId } from "mongodb";
import Stripe from "stripe";
import { getDB } from "../../config/db.js";
import { getStripe } from "../../config/stripe.js";
import { getClientUrl } from "../../config/sslcommerz.js";
import {
  markOrderPaid,
  type OrderDoc,
  type PaymentStatus,
} from "../orders/orders.service.js";
import { OBJECT_ID_PATTERN } from "../products/products.routes.js";

/**
 * Server-side Stripe Checkout service.
 *
 * Every amount, currency and metadata value is derived from the pending order
 * document — never from client input. Orders are only ever marked paid after
 * Stripe itself confirms the payment (verified webhook event or a server-side
 * Checkout Session lookup), and the pending → paid transition stays atomic in
 * markOrderPaid() so duplicate confirmations can never double-charge or
 * duplicate cart cleanup.
 */

export class StripeCheckoutError extends Error {
  public readonly code: string;

  constructor(message: string, code = "PAYMENT_PROVIDER_ERROR") {
    super(message);
    this.name = "StripeCheckoutError";
    this.code = code;
  }
}

export interface StripeCheckoutInitResult {
  sessionId: string;
  checkoutUrl: string;
}

export type SessionVerification =
  | { ok: true }
  | { ok: false; reason: string };

export type StripeSettleOutcome =
  | { kind: "paid"; orderId: string }
  | { kind: "already_paid"; orderId: string }
  | { kind: "not_pending"; orderId: string; paymentStatus: PaymentStatus }
  | { kind: "not_found"; orderId: string };

export type WebhookProcessResult =
  | { processed: true; outcome: "paid" | "already_paid"; orderId: string }
  | { processed: false; reason: string; orderId?: string };

const CURRENCY_PATTERN = /^[A-Za-z]{3}$/;
const CHECKOUT_SESSION_ID_PATTERN = /^cs_[A-Za-z0-9_-]{1,255}$/;

export function isValidCheckoutSessionId(raw: unknown): raw is string {
  return typeof raw === "string" && CHECKOUT_SESSION_ID_PATTERN.test(raw.trim());
}

/**
 * Logs Stripe API failures without exposing secret keys, request headers or
 * full request/response payloads. Only non-sensitive classification fields
 * (type, code, HTTP status) are written to the server log.
 */
function logStripeError(context: string, error: Stripe.errors.StripeError): void {
  console.error(
    `[stripe] ${context}: type=${error.type} code=${error.code ?? "n/a"} status=${error.statusCode ?? "n/a"}`
  );
}

function isStripeError(error: unknown): error is Stripe.errors.StripeError {
  return error instanceof Stripe.errors.StripeError;
}

function extractPaymentIntentId(
  session: Stripe.Checkout.Session
): string | undefined {
  const paymentIntent = session.payment_intent;

  if (paymentIntent === null || paymentIntent === undefined) {
    return undefined;
  }

  if (typeof paymentIntent === "string") {
    return paymentIntent || undefined;
  }

  return paymentIntent.id;
}

/**
 * Creates a Stripe Checkout Session for an existing pending order using the
 * order's own totalCents/currency. Throws StripeCheckoutError with a safe,
 * user-presentable message when Stripe rejects the request.
 */
export async function createStripeCheckoutSession(params: {
  order: OrderDoc;
  buyer: { name: string; email: string };
}): Promise<StripeCheckoutInitResult> {
  const { order, buyer } = params;

  if (!order._id) {
    throw new StripeCheckoutError(
      "This order cannot be paid because it has no valid identifier.",
      "INVALID_ORDER"
    );
  }

  if (!Number.isSafeInteger(order.totalCents) || order.totalCents <= 0) {
    throw new StripeCheckoutError(
      "This order has an invalid total and cannot be paid.",
      "INVALID_ORDER_TOTAL"
    );
  }

  const currency = order.currency.trim();

  if (!CURRENCY_PATTERN.test(currency)) {
    throw new StripeCheckoutError(
      "This order uses a currency that cannot be paid through Stripe.",
      "UNSUPPORTED_ORDER_CURRENCY"
    );
  }

  const orderId = String(order._id);

  const productSummary =
    order.items
      .map((item) => item.title)
      .join(", ")
      .slice(0, 250) || "PixelMart Digital Product";

  const clientUrl = getClientUrl();
  const stripe = getStripe();

  let session: Stripe.Checkout.Session;

  try {
    session = await stripe.checkout.sessions.create({
      mode: "payment",
      client_reference_id: order.tranId,
      ...(buyer.email.trim() ? { customer_email: buyer.email.trim() } : {}),
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: currency.toLowerCase(),
            unit_amount: order.totalCents,
            product_data: {
              name: productSummary,
              description: `${order.items.length} digital item(s) from PixelMart`,
            },
          },
        },
      ],
      // Order ID and transaction ID are attached both to the Checkout Session
      // and to the resulting PaymentIntent so webhook/confirm verification can
      // always tie a Stripe payment back to exactly one order.
      metadata: {
        orderId,
        tranId: order.tranId,
      },
      payment_intent_data: {
        metadata: {
          orderId,
          tranId: order.tranId,
        },
      },
      success_url: `${clientUrl}/orders/success?orderId=${encodeURIComponent(orderId)}&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${clientUrl}/orders/cancelled?orderId=${encodeURIComponent(orderId)}`,
    });
  } catch (error) {
    if (isStripeError(error)) {
      logStripeError(`checkout session creation failed for order ${orderId}`, error);
      throw new StripeCheckoutError(
        "Stripe could not create a checkout session for this order. Please try again."
      );
    }
    throw error;
  }

  if (!session.url) {
    throw new StripeCheckoutError(
      "Stripe did not return a checkout URL for this order."
    );
  }

  return {
    sessionId: session.id,
    checkoutUrl: session.url,
  };
}

/**
 * Fetches a Checkout Session directly from Stripe using the server's secret
 * key. The result is authoritative — nothing here trusts client input.
 */
export async function retrieveCheckoutSession(
  sessionId: string
): Promise<Stripe.Checkout.Session> {
  const trimmed = sessionId.trim();

  if (!isValidCheckoutSessionId(trimmed)) {
    throw new StripeCheckoutError(
      "The checkout session reference is invalid.",
      "PAYMENT_SESSION_INVALID"
    );
  }

  try {
    return await getStripe().checkout.sessions.retrieve(trimmed);
  } catch (error) {
    if (isStripeError(error)) {
      logStripeError("checkout session retrieval failed", error);
      if (error.statusCode === 404 || error.code === "resource_missing") {
        throw new StripeCheckoutError(
          "The checkout session could not be found. Please start the payment again.",
          "PAYMENT_SESSION_INVALID"
        );
      }
      throw new StripeCheckoutError(
        "Stripe could not verify this checkout session right now. Please try again."
      );
    }
    throw error;
  }
}

/**
 * Verifies that a Stripe Checkout Session provably belongs to the given order
 * and that Stripe actually collected the exact amount in the exact currency.
 * Any mismatch is reported and must block the paid transition.
 */
export function verifyCheckoutSessionForOrder(
  session: Stripe.Checkout.Session,
  order: OrderDoc
): SessionVerification {
  if (session.mode !== "payment") {
    return { ok: false, reason: "unexpected_checkout_mode" };
  }

  if (session.status !== "complete") {
    return { ok: false, reason: "checkout_not_complete" };
  }

  // Only a session Stripe reports as paid may mark an order paid.
  if (session.payment_status !== "paid") {
    return { ok: false, reason: "checkout_not_paid" };
  }

  const metadataOrderId =
    typeof session.metadata?.orderId === "string"
      ? session.metadata.orderId.trim()
      : "";
  const metadataTranId =
    typeof session.metadata?.tranId === "string"
      ? session.metadata.tranId.trim()
      : "";

  if (metadataOrderId !== String(order._id)) {
    return { ok: false, reason: "metadata_order_mismatch" };
  }

  if (metadataTranId !== order.tranId) {
    return { ok: false, reason: "metadata_transaction_mismatch" };
  }

  if (session.amount_total !== order.totalCents) {
    return { ok: false, reason: "amount_mismatch" };
  }

  const sessionCurrency =
    typeof session.currency === "string"
      ? session.currency.trim().toLowerCase()
      : "";

  if (sessionCurrency !== order.currency.trim().toLowerCase()) {
    return { ok: false, reason: "currency_mismatch" };
  }

  if (!extractPaymentIntentId(session)) {
    return { ok: false, reason: "missing_payment_intent" };
  }

  return { ok: true };
}

/**
 * Applies a verified Checkout Session to its order through the existing
 * atomic markOrderPaid() transition (which also performs the idempotent cart
 * cleanup). Must only be called after verifyCheckoutSessionForOrder() passed.
 */
export async function settleOrderWithStripeSession(
  order: OrderDoc,
  session: Stripe.Checkout.Session
): Promise<StripeSettleOutcome> {
  const orderId = String(order._id);

  const transition = await markOrderPaid(order.tranId, {
    sessionId: session.id,
    paymentIntentId: extractPaymentIntentId(session),
  });

  switch (transition.outcome) {
    case "marked_paid":
      return { kind: "paid", orderId };
    case "already_paid":
      return { kind: "already_paid", orderId };
    case "not_found":
      return { kind: "not_found", orderId };
    default:
      // failed/cancelled orders are never revived by a webhook.
      return {
        kind: "not_pending",
        orderId,
        paymentStatus: transition.order.paymentStatus,
      };
  }
}

/**
 * Handles a verified `checkout.session.completed` event:
 * resolve the order from event metadata, verify the session against the order
 * document, then settle through the atomic pending → paid transition.
 * Processing is idempotent — duplicate deliveries return already_paid without
 * changing anything.
 */
export async function processCheckoutSessionCompleted(
  session: Stripe.Checkout.Session
): Promise<WebhookProcessResult> {
  const rawOrderId =
    typeof session.metadata?.orderId === "string"
      ? session.metadata.orderId.trim()
      : "";

  if (
    !rawOrderId ||
    !OBJECT_ID_PATTERN.test(rawOrderId) ||
    !ObjectId.isValid(rawOrderId)
  ) {
    return { processed: false, reason: "missing_or_invalid_order_id" };
  }

  const orderId = rawOrderId;

  const order = await getDB()
    .collection<OrderDoc>("order")
    .findOne({ _id: new ObjectId(orderId) });

  if (!order?._id) {
    return { processed: false, reason: "order_not_found", orderId };
  }

  const verification = verifyCheckoutSessionForOrder(session, order);

  if (!verification.ok) {
    return { processed: false, reason: verification.reason, orderId };
  }

  const outcome = await settleOrderWithStripeSession(order, session);

  if (outcome.kind === "paid" || outcome.kind === "already_paid") {
    return { processed: true, outcome: outcome.kind, orderId };
  }

  if (outcome.kind === "not_found") {
    return { processed: false, reason: "order_not_found", orderId };
  }

  return { processed: false, reason: "order_not_pending", orderId };
}

export { StripeNotConfiguredError } from "../../config/stripe.js";
