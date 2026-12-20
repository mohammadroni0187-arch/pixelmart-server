/**
 * Server-side SSLCommerz configuration.
 *
 * Credentials are read lazily so the rest of the API continues running when
 * SSLCommerz sandbox credentials are not configured yet. Never expose these
 * values to the frontend or log them.
 */

export interface SslcommerzConfig {
  storeId: string;
  storePasswd: string;
  isLive: boolean;
  initUrl: string;
  validationUrl: string;
  apiPublicUrl: string;
  clientUrl: string;
}

const SANDBOX_INIT_URL = "https://sandbox.sslcommerz.com/gwprocess/v4/api.php";
const SANDBOX_VALIDATION_URL =
  "https://sandbox.sslcommerz.com/validator/api/validationserverAPI.php";

const LIVE_INIT_URL = "https://securepay.sslcommerz.com/gwprocess/v4/api.php";
const LIVE_VALIDATION_URL =
  "https://securepay.sslcommerz.com/validator/api/validationserverAPI.php";

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

export function getClientUrl(): string {
  const raw = process.env.CLIENT_URL?.trim();
  return trimTrailingSlash(raw || "http://localhost:3000");
}

export function getApiPublicUrl(): string {
  const raw = process.env.API_PUBLIC_URL?.trim();
  return trimTrailingSlash(raw || "http://localhost:5000");
}

export function isSslcommerzConfigured(): boolean {
  const storeId = process.env.SSLCOMMERZ_STORE_ID?.trim() ?? "";
  const storePasswd = process.env.SSLCOMMERZ_STORE_PASSWD?.trim() ?? "";
  return storeId.length > 0 && storePasswd.length > 0;
}

export class SslcommerzNotConfiguredError extends Error {
  constructor(
    message = "SSLCommerz sandbox credentials are not configured on the server."
  ) {
    super(message);
    this.name = "SslcommerzNotConfiguredError";
  }
}

export function getSslcommerzConfig(): SslcommerzConfig {
  const storeId = process.env.SSLCOMMERZ_STORE_ID?.trim() ?? "";
  const storePasswd = process.env.SSLCOMMERZ_STORE_PASSWD?.trim() ?? "";

  if (!storeId || !storePasswd) {
    throw new SslcommerzNotConfiguredError();
  }

  const isLive = process.env.SSLCOMMERZ_IS_LIVE === "true";

  return {
    storeId,
    storePasswd,
    isLive,
    initUrl: isLive ? LIVE_INIT_URL : SANDBOX_INIT_URL,
    validationUrl: isLive ? LIVE_VALIDATION_URL : SANDBOX_VALIDATION_URL,
    apiPublicUrl: getApiPublicUrl(),
    clientUrl: getClientUrl(),
  };
}
