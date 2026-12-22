
/**
 * Resolves the list of browser origins allowed to talk to the API with
 * credentials (CORS) and the origins Better Auth accepts callbacks from.
 *
 * Both the Express CORS middleware and Better Auth `trustedOrigins` must agree,
 * otherwise a signed-in browser can pass CORS but fail the auth check (or vice
 * versa). Reading them from one place keeps them in sync.
 *
 * Configuration:
 *   CLIENT_URL    single origin, e.g. https://pixelmart.vercel.app
 *   CLIENT_ORIGINS  optional comma-separated list for multiple frontends
 *
 * Local development origins are only added outside production so a deployed
 * instance never accepts a localhost browser.
 */
const LOCAL_ORIGINS = ["http://localhost:3000", "http://127.0.0.1:3000"];

function parseOriginList(raw: string | undefined): string[] {
  if (!raw) return [];

  return raw
    .split(",")
    .map((entry) => entry.trim().replace(/\/+$/, ""))
    .filter((entry) => entry.length > 0);
}

export function getTrustedOrigins(): string[] {
  const configured = [
    ...parseOriginList(process.env.CLIENT_ORIGINS),
    ...parseOriginList(process.env.CLIENT_URL),
  ];

  const local = process.env.NODE_ENV === "production" ? [] : LOCAL_ORIGINS;

  // De-duplicate while preserving order.
  return Array.from(new Set([...configured, ...local]));
}

/** CORS `origin` callback: allow configured origins, same-origin, and no-origin. */
export function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return true; // curl, server-to-server, same-origin requests

  const normalized = origin.trim().replace(/\/+$/, "");
  return getTrustedOrigins().includes(normalized);
}
