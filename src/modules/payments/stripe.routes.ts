
import { Router } from "express";
import { ObjectId } from "mongodb";
import type Stripe from "stripe";
import { getDB } from "../../config/db.js";
import {
  getStripe,
  getStripeWebhookSecret,
  isStripeConfigured,
  isStripeWebhookConfigured,
  StripeNotConfiguredError,
} from "../../config/stripe.js";
import { authenticate } from "../../middleware/authenticate.js";
import { authorize } from "../../middleware/authorize.js";
import {
  markOrderCancelled,
  markOrderFailed,
  markOrderPaid,
  PaymentSessionSaveError,
  saveOrderStripeCheckoutSession,
  type OrderDoc,
} from "../orders/orders.service.js";
import { OBJECT_ID_PATTERN } from "../products/products.routes.js";
import {
  createStripeCheckoutSession,
  isValidCheckoutSessionId,
  processCheckoutSessionCompleted,
  retrieveCheckoutSession,
  settleOrderWithStripeSession,
  StripeCheckoutError,
  verifyCheckoutSessionForOrder,
} from "./stripe.service.js";

const router = Router();

function readOrderId(raw: unknown): string | null {
  const orderId = typeof raw === "string" ? raw.trim() : raw;

  if (
    typeof orderId !== "string" ||
    !OBJECT_ID_PATTERN.test(orderId) ||
    !ObjectId.isValid(orderId)
  ) {
    return null;
  }

  return orderId;
}

// POST /api/payments/stripe/checkout
// Authenticated buyers only. Amount and currency always come from the order
// document on the server — the client only supplies the orderId.
router.post(
  "/checkout",
  authenticate,
  authorize("buyer"),
  async (req, res, next) => {
    try {
      const user = res.locals.authUser;
      const orderId = readOrderId(req.body?.orderId);

      if (!orderId) {
        return res.status(400).json({
          success: false,
          message: "A valid orderId is required",
        });
      }

      const order = await getDB()
        .collection<OrderDoc>("order")
        .findOne({
          _id: new ObjectId(orderId),
          buyerId: user.id,
        });

      if (!order || !order._id) {
        return res.status(404).json({
          success: false,
          message: "Order not found",
        });
      }

      if (
        order.orderStatus !== "pending" ||
        order.paymentStatus !== "pending"
      ) {
        return res.status(409).json({
          success: false,
          message: `Cannot start checkout for an order with status "${order.paymentStatus}".`,
        });
      }

      if (!isStripeConfigured()) {
        return res.status(503).json({
          success: false,
          code: "PAYMENT_GATEWAY_NOT_CONFIGURED",
          message:
            "Stripe is not configured on the server. Your order is saved as pending and no payment was processed.",
          orderId: String(order._id),
          tranId: order.tranId,
        });
      }

      const result = await createStripeCheckoutSession({
        order,
        buyer: {
          name: user.name,
          email: user.email,
        },
      });

      // Persist the session ID + provider only while the order is still pending.
      await saveOrderStripeCheckoutSession(order._id, result.sessionId);

      return res.json({
        success: true,
        orderId: String(order._id),
        tranId: order.tranId,
        checkoutUrl: result.checkoutUrl,
      });
    } catch (error) {
      if (error instanceof PaymentSessionSaveError) {
        return res.status(409).json({
          success: false,
          code: "PAYMENT_SESSION_NOT_SAVED",
          message:
            "The order is no longer pending. Payment session could not be saved. Please check your order status.",
        });
      }

      if (error instanceof StripeNotConfiguredError) {
        return res.status(503).json({
          success: false,
          code: "PAYMENT_GATEWAY_NOT_CONFIGURED",
          message: error.message,
        });
      }

      if (error instanceof StripeCheckoutError) {
        return res.status(
          error.code === "PAYMENT_PROVIDER_ERROR" ? 502 : 400
        ).json({
          success: false,
          code: error.code,
          message: error.message,
        });
      }

      next(error);
    }
  }
);

// POST /api/payments/stripe/confirm
// Server-side payment confirmation for the buyer returning from Stripe
// Checkout. The session is re-fetched from Stripe with the secret key and
// fully re-verified before any state change — the browser redirect itself
// never proves payment. Safe to call repeatedly (idempotent).
router.post(
  "/confirm",
  authenticate,
  authorize("buyer"),
  async (req, res, next) => {
    try {
      const user = res.locals.authUser;
      const orderId = readOrderId(req.body?.orderId);
      const rawSessionId = req.body?.sessionId;

      if (!orderId) {
        return res.status(400).json({
          success: false,
          message: "A valid orderId is required",
        });
      }

      if (!isValidCheckoutSessionId(rawSessionId)) {
        return res.status(400).json({
          success: false,
          message: "A valid Stripe checkout session ID is required",
        });
      }

      const order = await getDB()
        .collection<OrderDoc>("order")
        .findOne({
          _id: new ObjectId(orderId),
          buyerId: user.id,
        });

      if (!order || !order._id) {
        return res.status(404).json({
          success: false,
          message: "Order not found",
        });
      }

      // Idempotent short-circuit: already-verified orders stay untouched.
      if (order.paymentStatus === "paid") {
        return res.json({
          success: true,
          orderId: String(order._id),
          paymentStatus: "paid",
          alreadyPaid: true,
        });
      }

      if (
        order.orderStatus !== "pending" ||
        order.paymentStatus !== "pending"
      ) {
        return res.status(409).json({
          success: false,
          code: "ORDER_NOT_PENDING",
          message: `This order is already ${order.paymentStatus}.`,
          orderId: String(order._id),
          paymentStatus: order.paymentStatus,
        });
      }

      if (!isStripeConfigured()) {
        return res.status(503).json({
          success: false,
          code: "PAYMENT_GATEWAY_NOT_CONFIGURED",
          message:
            "Stripe is not configured on the server. No payment was processed.",
          orderId: String(order._id),
          tranId: order.tranId,
        });
      }

      // Authoritative server-side lookup of the session at Stripe.
      const session = await retrieveCheckoutSession(rawSessionId);

      const verification = verifyCheckoutSessionForOrder(session, order);

      if (!verification.ok) {
        // Never change order state on a session that does not prove payment.
        console.error(
          `[stripe] confirm rejected for order ${String(order._id)}: ${verification.reason}`
        );
        return res.status(400).json({
          success: false,
          code: "PAYMENT_VERIFICATION_FAILED",
          message:
            "Stripe could not verify this payment for your order. Your order was not changed.",
          orderId: String(order._id),
        });
      }

      const outcome = await settleOrderWithStripeSession(order, session);

      if (outcome.kind === "paid" || outcome.kind === "already_paid") {
        return res.json({
          success: true,
          orderId: outcome.orderId,
          paymentStatus: "paid",
        });
      }

      if (outcome.kind === "not_found") {
        return res.status(404).json({
          success: false,
          message: "Order not found",
        });
      }

      return res.status(409).json({
        success: false,
        code: "ORDER_NOT_PENDING",
        message: `This order is already ${outcome.paymentStatus}.`,
        orderId: outcome.orderId,
        paymentStatus: outcome.paymentStatus,
      });
    } catch (error) {
      if (error instanceof StripeNotConfiguredError) {
        return res.status(503).json({
          success: false,
          code: "PAYMENT_GATEWAY_NOT_CONFIGURED",
          message: error.message,
        });
      }

      if (error instanceof StripeCheckoutError) {
        return res.status(
          error.code === "PAYMENT_SESSION_INVALID" ? 400 : 502
        ).json({
          success: false,
          code: error.code,
          message: error.message,
        });
      }

      next(error);
    }
  }
);

// POST /api/payments/stripe/cancel
// Called by the buyer landing on /orders/cancelled. Marks a still-pending
// order as cancelled so abandoned checkouts do not stay pending forever.
//
// Verification rules (mirrors /confirm, in reverse):
//   - a PAID order is never downgraded — it is settled instead, using the
//     same server-side session verification as /confirm;
//   - an order whose stored Stripe session still exists is only cancelled
//     after Stripe reports it as NOT paid;
//   - an order with no session yet (buyer never reached Stripe) is cancelled
//     directly — there is no payment that could exist.
router.post(
  "/cancel",
  authenticate,
  authorize("buyer"),
  async (req, res, next) => {
    try {
      const user = res.locals.authUser;
      const orderId = readOrderId(req.body?.orderId);

      if (!orderId) {
        return res.status(400).json({
          success: false,
          message: "A valid orderId is required",
        });
      }

      const order = await getDB()
        .collection<OrderDoc>("order")
        .findOne({
          _id: new ObjectId(orderId),
          buyerId: user.id,
        });

      if (!order || !order._id) {
        return res.status(404).json({
          success: false,
          message: "Order not found",
        });
      }

      // Idempotent: terminal orders keep their state.
      if (order.paymentStatus !== "pending") {
        return res.json({
          success: true,
          orderId: String(order._id),
          paymentStatus: order.paymentStatus,
          alreadySettled: true,
        });
      }

      const storedSessionId =
        typeof order.payment.sessionId === "string"
          ? order.payment.sessionId
          : null;

      if (storedSessionId && isStripeConfigured()) {
        // Ask Stripe what actually happened before changing any state.
        const session = await retrieveCheckoutSession(storedSessionId);
        const verification = verifyCheckoutSessionForOrder(session, order);

        if (verification.ok) {
          // The buyer did pay (webhook/confirm may just not have run yet).
          const outcome = await settleOrderWithStripeSession(order, session);
          const paymentStatus =
            outcome.kind === "paid" || outcome.kind === "already_paid"
              ? "paid"
              : outcome.kind === "not_pending"
                ? outcome.paymentStatus
                : "pending";

          return res.json({
            success: true,
            orderId: outcome.orderId,
            paymentStatus,
            settledFromSession:
              outcome.kind === "paid" || outcome.kind === "already_paid",
          });
        }

        if (session.payment_status === "paid") {
          // Paid but not verifiable against this order — never guess.
          console.error(
            `[stripe] cancel rejected for order ${String(order._id)}: ${verification.reason}`
          );
          return res.status(409).json({
            success: false,
            code: "PAYMENT_VERIFICATION_FAILED",
            message:
              "Stripe reports a payment for this order that could not be verified. Check your order status before retrying.",
            orderId: String(order._id),
          });
        }
      }

      const outcome = await markOrderCancelled(
        order.tranId,
        "Buyer cancelled the Stripe checkout"
      );

      if (outcome.outcome === "not_found") {
        return res.status(404).json({
          success: false,
          message: "Order not found",
        });
      }

      return res.json({
        success: true,
        orderId: String(order._id),
        paymentStatus: outcome.order.paymentStatus,
        cancelled: outcome.outcome === "marked_cancelled",
      });
    } catch (error) {
      if (error instanceof StripeCheckoutError) {
        return res.status(502).json({
          success: false,
          code: error.code,
          message:
            "Could not verify the payment status with Stripe. Your order was not changed.",
        });
      }

      next(error);
    }
  }
);

// POST /api/payments/stripe/webhook
// Stripe calls this endpoint; no browser session exists here. The raw request
// body is mounted in app.ts BEFORE express.json() so the signature can be
// verified against the exact bytes Stripe sent. Events that do not verify are
// rejected with 400 and never touch the database.
router.post("/webhook", async (req, res) => {
  const signature = req.headers["stripe-signature"];

  if (typeof signature !== "string" || !signature.trim()) {
    return res.status(400).json({
      success: false,
      message: "Missing Stripe signature",
    });
  }

  if (!isStripeConfigured() || !isStripeWebhookConfigured()) {
    return res.status(503).json({
      success: false,
      code: "PAYMENT_GATEWAY_NOT_CONFIGURED",
      message: "Stripe webhook is not configured on the server.",
    });
  }

  let event: Stripe.Event;

  try {
    event = getStripe().webhooks.constructEvent(
      req.body,
      signature,
      getStripeWebhookSecret()
    );
  } catch {
    console.error("[stripe] webhook signature verification failed");
    return res.status(400).json({
      success: false,
      message: "Invalid Stripe webhook signature",
    });
  }

  if (event.type === "checkout.session.expired") {
    // The buyer abandoned checkout and Stripe expired the session: the order
    // can never be paid through it, so record the failed attempt instead of
    // leaving the order pending forever. Signature-verified, and the atomic
    // pending→failed filter makes replays harmless.
    const expiredSession = event.data.object as Stripe.Checkout.Session;
    const expiredOrderId =
      typeof expiredSession.metadata?.orderId === "string"
        ? expiredSession.metadata.orderId.trim()
        : "";

    if (OBJECT_ID_PATTERN.test(expiredOrderId) && ObjectId.isValid(expiredOrderId)) {
      const order = await getDB()
        .collection<OrderDoc>("order")
        .findOne(
          { _id: new ObjectId(expiredOrderId) },
          { projection: { tranId: 1, orderStatus: 1, paymentStatus: 1 } }
        );

      if (order && order.orderStatus === "pending" && order.paymentStatus === "pending") {
        await markOrderFailed(order.tranId, "Stripe checkout session expired before payment");
      }
    }

    return res.json({
      success: true,
      received: true,
      processed: true,
      reason: "checkout_session_expired",
    });
  }

  if (event.type !== "checkout.session.completed") {
    // Acknowledged and intentionally ignored: only verified completed
    // checkout sessions may mark an order paid.
    return res.json({
      success: true,
      received: true,
      processed: false,
      reason: "event_type_ignored",
    });
  }

  const session = event.data.object as Stripe.Checkout.Session;

  try {
    const result = await processCheckoutSessionCompleted(session);

    if (!result.processed) {
      // The signature already verified; replaying the event cannot change the
      // outcome, so log the anomaly and acknowledge instead of retrying.
      console.error(
        `[stripe] webhook not applied for event ${event.id} (${result.reason}${result.orderId ? `, order ${result.orderId}` : ""})`
      );
    }

    return res.json({
      success: true,
      received: true,
      processed: result.processed,
      ...(result.processed ? {} : { reason: result.reason }),
    });
  } catch (error) {
    // Transient failure (e.g. database unavailable): tell Stripe to retry.
    console.error(
      "[stripe] webhook processing failed:",
      error instanceof Error ? error.message : error
    );
    return res.status(500).json({
      success: false,
      received: true,
      processed: false,
    });
  }
});

export default router;
