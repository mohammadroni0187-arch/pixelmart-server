
import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDB } from "../../config/db.js";
import {
  getClientUrl,
  isSslcommerzConfigured,
  SslcommerzNotConfiguredError,
} from "../../config/sslcommerz.js";
import { authenticate } from "../../middleware/authenticate.js";
import { authorize } from "../../middleware/authorize.js";
import {
  markOrderPaid,
  saveOrderPaymentSession,
  PaymentSessionSaveError,
  type OrderDoc,
} from "../orders/orders.service.js";
import { OBJECT_ID_PATTERN } from "../products/products.routes.js";
import {
  initiateSslcommerzPayment,
  validateSslcommerzTransaction,
  verifyValidationPayload,
} from "./sslcommerz.service.js";

const router = Router();

function cleanParam(raw: unknown, maxLength = 128): string {
  if (typeof raw !== "string") return "";
  return raw.trim().slice(0, maxLength);
}

function redirectUrl(
  statusPath: "success" | "failed" | "cancelled",
  params: Record<string, string | undefined>
): string {
  const url = new URL(`${getClientUrl()}/orders/${statusPath}`);

  for (const [key, value] of Object.entries(params)) {
    if (value) url.searchParams.set(key, value);
  }

  return url.toString();
}

function orderDetailUrl(orderId: string): string {
  return `${getClientUrl()}/orders/${encodeURIComponent(orderId)}`;
}

type VerifyOutcome =
  | { kind: "paid"; orderId: string }
  | { kind: "already_paid"; orderId: string }
  | { kind: "cancelled"; orderId: string }
  | {
      kind: "failed";
      orderId?: string;
      reason: string;
      httpStatus: number;
    }
  | { kind: "not_configured"; orderId: string };

async function processVerifiedSuccessCallback(
  tranId: string,
  valId: string
): Promise<VerifyOutcome> {
  if (!tranId) {
    return {
      kind: "failed",
      reason: "missing_transaction",
      httpStatus: 400,
    };
  }

  const order = await getDB()
    .collection<OrderDoc>("order")
    .findOne({ tranId });

  if (!order || !order._id) {
    return {
      kind: "failed",
      reason: "order_not_found",
      httpStatus: 404,
    };
  }

  const orderId = String(order._id);

  // Never process the same payment twice.
  if (order.paymentStatus === "paid") {
    return { kind: "already_paid", orderId };
  }

  // Do not revive a terminal order.
  if (order.paymentStatus !== "pending") {
    return order.paymentStatus === "cancelled"
      ? { kind: "cancelled", orderId }
      : {
          kind: "failed",
          orderId,
          reason: "order_not_pending",
          httpStatus: 409,
        };
  }

  if (!valId) {
    return {
      kind: "failed",
      orderId,
      reason: "missing_validation_id",
      httpStatus: 400,
    };
  }

  if (!isSslcommerzConfigured()) {
    return { kind: "not_configured", orderId };
  }

  let validation;

  try {
    // Verify payment directly with SSLCommerz from the backend.
    validation = await validateSslcommerzTransaction(valId);
  } catch {
    return {
      kind: "failed",
      orderId,
      reason: "validation_unreachable",
      httpStatus: 502,
    };
  }

  const check = verifyValidationPayload(order, validation, valId);

  if (!check.ok) {
    // IMPORTANT:
    // Invalid callback must NOT change the order status.
    // Keep it pending until a valid payment result is received.
    return {
      kind: "failed",
      orderId,
      reason: "verification_failed",
      httpStatus: 400,
    };
  }

  const transition = await markOrderPaid(tranId, {
    valId:
      typeof validation.val_id === "string"
        ? validation.val_id
        : valId,
    bankTranId:
      typeof validation.bank_tran_id === "string"
        ? validation.bank_tran_id
        : undefined,
    cardType:
      typeof validation.card_type === "string"
        ? validation.card_type
        : undefined,
    cardBrand:
      typeof validation.card_brand === "string"
        ? validation.card_brand
        : undefined,
    storeAmount:
      validation.store_amount !== undefined
        ? String(validation.store_amount)
        : undefined,
    riskLevel:
      validation.risk_level !== undefined
        ? String(validation.risk_level)
        : "0",
  });

  if (transition.outcome === "marked_paid") {
    return { kind: "paid", orderId };
  }

  if (transition.outcome === "already_paid") {
    return { kind: "already_paid", orderId };
  }

  if (transition.outcome === "not_found") {
    return {
      kind: "failed",
      reason: "order_not_found",
      httpStatus: 404,
    };
  }

  if (transition.order.paymentStatus === "cancelled") {
    return { kind: "cancelled", orderId };
  }

  return {
    kind: "failed",
    orderId,
    reason: "order_not_pending",
    httpStatus: 409,
  };
}

// POST /api/payments/sslcommerz/initiate
// Only authenticated buyers can initiate payment.
router.post(
  "/initiate",
  authenticate,
  authorize("buyer"),
  async (req, res, next) => {
    try {
      const user = res.locals.authUser;
      const rawOrderId = req.body?.orderId;

      const orderId =
        typeof rawOrderId === "string"
          ? rawOrderId.trim()
          : rawOrderId;

      if (
        typeof orderId !== "string" ||
        !OBJECT_ID_PATTERN.test(orderId) ||
        !ObjectId.isValid(orderId)
      ) {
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
          message: `Cannot initiate payment for an order with status "${order.paymentStatus}".`,
        });
      }

      if (!isSslcommerzConfigured()) {
        return res.status(503).json({
          success: false,
          code: "PAYMENT_GATEWAY_NOT_CONFIGURED",
          message:
            "SSLCommerz sandbox credentials are not configured on the server. Your order is saved as pending and no payment was processed.",
          orderId: String(order._id),
          tranId: order.tranId,
        });
      }

      const result = await initiateSslcommerzPayment({
        order,
        buyer: {
          name: user.name,
          email: user.email,
        },
      });

      await saveOrderPaymentSession(
        order._id,
        result.sessionKey,
        result.gatewayUrl
      );

      return res.json({
        success: true,
        orderId: String(order._id),
        tranId: order.tranId,
        gatewayUrl: result.gatewayUrl,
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

      if (error instanceof SslcommerzNotConfiguredError) {
        return res.status(503).json({
          success: false,
          code: "PAYMENT_GATEWAY_NOT_CONFIGURED",
          message: error.message,
        });
      }

      next(error);
    }
  }
);

// POST /api/payments/sslcommerz/success
// A success callback is trusted only after server-side verification.
router.post("/success", async (req, res, next) => {
  try {
    const tranId = cleanParam(req.body?.tran_id);
    const valId = cleanParam(req.body?.val_id);

    const outcome = await processVerifiedSuccessCallback(
      tranId,
      valId
    );

    if (
      outcome.kind === "paid" ||
      outcome.kind === "already_paid"
    ) {
      return res.redirect(
        303,
        redirectUrl("success", { orderId: outcome.orderId })
      );
    }

    if (outcome.kind === "cancelled") {
      return res.redirect(
        303,
        redirectUrl("cancelled", { orderId: outcome.orderId })
      );
    }

    if (outcome.kind === "failed") {
      return res.redirect(
        303,
        redirectUrl("failed", {
          orderId: outcome.orderId,
          reason: outcome.reason,
        })
      );
    }

    return res.redirect(
      303,
      redirectUrl("failed", {
        orderId: outcome.orderId,
        reason: "gateway_not_configured",
      })
    );
  } catch (error) {
    next(error);
  }
});

// GET /success cannot prove payment.
// Check the database and never change payment status here.
router.get("/success", async (req, res, next) => {
  try {
    const tranId = cleanParam(req.query.tran_id);

    if (tranId) {
      const order = await getDB()
        .collection<OrderDoc>("order")
        .findOne({ tranId });

      if (order?._id) {
        const orderId = String(order._id);

        if (order.paymentStatus === "paid") {
          return res.redirect(
            303,
            redirectUrl("success", { orderId })
          );
        }

        if (order.paymentStatus === "cancelled") {
          return res.redirect(
            303,
            redirectUrl("cancelled", { orderId })
          );
        }

        if (order.paymentStatus === "failed") {
          return res.redirect(
            303,
            redirectUrl("failed", { orderId })
          );
        }

        // Pending orders go to their detail page.
        return res.redirect(303, orderDetailUrl(orderId));
      }
    }

    return res.redirect(
      303,
      redirectUrl("failed", {
        reason: "unverified_redirect",
      })
    );
  } catch (error) {
    next(error);
  }
});

// POST /fail
// An unverified failure callback must not modify the order.
router.post("/fail", async (req, res, next) => {
  try {
    const tranId = cleanParam(req.body?.tran_id);

    if (!tranId) {
      return res.redirect(
        303,
        redirectUrl("failed", {
          reason: "missing_transaction",
        })
      );
    }

    const order = await getDB()
      .collection<OrderDoc>("order")
      .findOne({ tranId });

    if (!order?._id) {
      return res.redirect(
        303,
        redirectUrl("failed", {
          reason: "order_not_found",
        })
      );
    }

    const orderId = String(order._id);

    if (order.paymentStatus === "paid") {
      return res.redirect(
        303,
        redirectUrl("success", { orderId })
      );
    }

    if (order.paymentStatus === "cancelled") {
      return res.redirect(
        303,
        redirectUrl("cancelled", { orderId })
      );
    }

    if (order.paymentStatus === "failed") {
      return res.redirect(
        303,
        redirectUrl("failed", { orderId })
      );
    }

    // Keep pending. This callback has not been verified.
    return res.redirect(303, orderDetailUrl(orderId));
  } catch (error) {
    next(error);
  }
});

// POST /cancel
// An unverified cancellation callback must not modify the order.
router.post("/cancel", async (req, res, next) => {
  try {
    const tranId = cleanParam(req.body?.tran_id);

    if (!tranId) {
      return res.redirect(
        303,
        redirectUrl("cancelled", {
          reason: "missing_transaction",
        })
      );
    }

    const order = await getDB()
      .collection<OrderDoc>("order")
      .findOne({ tranId });

    if (!order?._id) {
      return res.redirect(
        303,
        redirectUrl("cancelled", {
          reason: "order_not_found",
        })
      );
    }

    const orderId = String(order._id);

    if (order.paymentStatus === "paid") {
      return res.redirect(
        303,
        redirectUrl("success", { orderId })
      );
    }

    if (order.paymentStatus === "failed") {
      return res.redirect(
        303,
        redirectUrl("failed", { orderId })
      );
    }

    if (order.paymentStatus === "cancelled") {
      return res.redirect(
        303,
        redirectUrl("cancelled", { orderId })
      );
    }

    // Keep pending. This callback has not been verified.
    return res.redirect(303, orderDetailUrl(orderId));
  } catch (error) {
    next(error);
  }
});

// POST /ipn
// Successful IPN must pass server-side transaction validation.
// Failure/cancellation IPNs are not allowed to change order status.
router.post("/ipn", async (req, res, next) => {
  try {
    const tranId = cleanParam(req.body?.tran_id);
    const valId = cleanParam(req.body?.val_id);
    const gatewayStatus = cleanParam(
      req.body?.status,
      32
    ).toUpperCase();

    if (!tranId) {
      return res.status(400).json({
        success: false,
        message: "Missing tran_id",
      });
    }

    if (
      gatewayStatus === "FAILED" ||
      gatewayStatus === "CANCELLED"
    ) {
      return res.status(202).json({
        success: true,
        message:
          "Unverified failure/cancellation callback received. Order status was not changed.",
      });
    }

    if (
      gatewayStatus !== "VALID" &&
      gatewayStatus !== "VALIDATED"
    ) {
      return res.status(400).json({
        success: false,
        message: "Unsupported or unverified gateway status",
      });
    }

    const outcome = await processVerifiedSuccessCallback(
      tranId,
      valId
    );

    if (
      outcome.kind === "paid" ||
      outcome.kind === "already_paid"
    ) {
      return res.json({
        success: true,
        message:
          outcome.kind === "already_paid"
            ? "Payment already processed"
            : "Payment verified",
        orderId: outcome.orderId,
      });
    }

    if (outcome.kind === "cancelled") {
      return res.status(409).json({
        success: false,
        message: "Order is already cancelled",
        orderId: outcome.orderId,
      });
    }

    if (outcome.kind === "failed") {
      return res.status(outcome.httpStatus).json({
        success: false,
        message: outcome.reason,
        ...(outcome.orderId
          ? { orderId: outcome.orderId }
          : {}),
      });
    }

    return res.status(503).json({
      success: false,
      code: "PAYMENT_GATEWAY_NOT_CONFIGURED",
      message:
        "SSLCommerz sandbox credentials are not configured on the server.",
      orderId: outcome.orderId,
    });
  } catch (error) {
    next(error);
  }
});

export default router;
