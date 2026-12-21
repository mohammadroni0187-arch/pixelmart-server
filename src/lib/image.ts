/**
 * Shared image helpers used by the API (auth hooks, seller product routes,
 * Cloudinary image upload endpoints). Kept dependency-free so it can be
 * imported from any server module.
 */

export const MAX_IMAGE_URL_LENGTH = 2048;
export const MAX_IMAGE_UPLOAD_BYTES = 5 * 1024 * 1024; // 5 MB

export const ALLOWED_IMAGE_MIME_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
] as const;

export type AllowedImageMimeType = (typeof ALLOWED_IMAGE_MIME_TYPES)[number];

const MIME_TO_FORMAT: Record<
  AllowedImageMimeType,
  "jpg" | "png" | "webp" | "gif"
> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
};

export function mimeToImageFormat(
  mime: AllowedImageMimeType
): "jpg" | "png" | "webp" | "gif" {
  return MIME_TO_FORMAT[mime];
}

export type ParsedImageUrl =
  | { ok: true; value: string | null }
  | { ok: false; message: string };

/**
 * Validates an optional image URL.
 * - `undefined`, `null` and blank strings normalize to `null` (no image).
 * - Only absolute http(s) URLs are accepted; `javascript:`, `data:`, `blob:`
 *   and other schemes are rejected.
 * - Embedded credentials are rejected so stored URLs cannot smuggle secrets.
 */
export function validateOptionalImageUrl(raw: unknown): ParsedImageUrl {
  if (raw === undefined || raw === null) return { ok: true, value: null };

  if (typeof raw !== "string") {
    return { ok: false, message: "Image must be a valid http(s) image URL" };
  }

  const trimmed = raw.trim();
  if (trimmed === "") return { ok: true, value: null };

  if (trimmed.length > MAX_IMAGE_URL_LENGTH) {
    return {
      ok: false,
      message: `Image URL must be at most ${MAX_IMAGE_URL_LENGTH} characters`,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, message: "Image must be a valid http(s) image URL" };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, message: "Image URL must use http or https" };
  }

  if (!parsed.hostname || parsed.username !== "" || parsed.password !== "") {
    return { ok: false, message: "Image must be a valid http(s) image URL" };
  }

  // A hostname without a dot is only accepted for localhost (local dev / tests).
  if (!parsed.hostname.includes(".") && parsed.hostname !== "localhost") {
    return { ok: false, message: "Image must be a valid http(s) image URL" };
  }

  // Never allow private/authenticated Cloudinary URLs as public avatar or
  // thumbnail URLs.
  if (
    parsed.hostname.toLowerCase().endsWith("cloudinary.com") &&
    (parsed.pathname.includes("/authenticated/") ||
      parsed.pathname.includes("/private/") ||
      parsed.pathname.includes("/raw/"))
  ) {
    return {
      ok: false,
      message: "Private Cloudinary file URLs cannot be used as public images",
    };
  }

  return { ok: true, value: parsed.href };
}

export function isValidImageUrl(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const result = validateOptionalImageUrl(raw);
  return result.ok && result.value !== null;
}

function startsWithBytes(
  buffer: Uint8Array,
  signature: readonly number[]
): boolean {
  if (buffer.length < signature.length) return false;
  return signature.every((byte, index) => buffer[index] === byte);
}

function asciiAt(buffer: Uint8Array, start: number, length: number): string {
  if (buffer.length < start + length) return "";
  let out = "";
  for (let i = start; i < start + length; i += 1) {
    out += String.fromCharCode(buffer[i] ?? 0);
  }
  return out;
}

/**
 * Detects the real image type from the file's magic bytes. The declared MIME
 * type from the browser is user-controlled, so uploads must pass this check
 * before being uploaded to Cloudinary.
 */
export function detectImageMime(
  buffer: Uint8Array
): AllowedImageMimeType | null {
  if (startsWithBytes(buffer, [0xff, 0xd8, 0xff])) return "image/jpeg";

  if (startsWithBytes(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return "image/png";
  }

  const gifHeader = asciiAt(buffer, 0, 6);
  if (gifHeader === "GIF87a" || gifHeader === "GIF89a") return "image/gif";

  if (asciiAt(buffer, 0, 4) === "RIFF" && asciiAt(buffer, 8, 4) === "WEBP") {
    return "image/webp";
  }

  return null;
}
