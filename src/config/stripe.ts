import Stripe from "stripe";

let stripeInstance: Stripe | null = null;

export class StripeNotConfiguredError extends Error {
  constructor(
    message = "Stripe payment provider is not configured on the server."
  ) {
    super(message);
    this.name = "StripeNotConfiguredError";
  }
}

export function isStripeConfigured(): boolean {
  return Boolean(process.env.STRIPE_SECRET_KEY?.trim());
}

export function isStripeWebhookConfigured(): boolean {
  return Boolean(process.env.STRIPE_WEBHOOK_SECRET?.trim());
}

export function getStripeWebhookSecret(): string {
  const secret = process.env.STRIPE_WEBHOOK_SECRET?.trim();

  if (!secret) {
    throw new StripeNotConfiguredError(
      "Stripe webhook signing secret is not configured on the server."
    );
  }

  return secret;
}

export function getStripe(): Stripe {
  const secretKey = process.env.STRIPE_SECRET_KEY?.trim();

  if (!secretKey) {
    throw new StripeNotConfiguredError(
      "Stripe secret key is not configured on the server."
    );
  }

  if (!stripeInstance) {
    stripeInstance = new Stripe(secretKey);
  }

  return stripeInstance;
}
