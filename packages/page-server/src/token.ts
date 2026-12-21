export const PAGE_TOKEN_QUERY = "token";
export const PAGE_TOKEN_HEADER = "x-zeta-page-token";
export const PAGE_TOKEN_COOKIE = "zeta_page_token";

const encoder = new TextEncoder();

/** 32 random bytes as lowercase hex. Throws instead of falling back to weak RNG. */
export function createPageToken(byteLength = 32): string {
  if (!Number.isInteger(byteLength) || byteLength < 16) {
    throw new RangeError("Token must use at least 16 random bytes");
  }
  const bytes = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(bytes);
  let token = "";
  for (const byte of bytes) token += byte.toString(16).padStart(2, "0");
  return token;
}

/**
 * Compare two tokens without early-exit on the first differing byte. Empty
 * values never authenticate.
 */
export function constantTimeEqual(
  left: string | null | undefined,
  right: string | null | undefined,
): boolean {
  if (typeof left !== "string" || typeof right !== "string") return false;
  if (left.length === 0 || right.length === 0) return false;

  const a = encoder.encode(left);
  const b = encoder.encode(right);
  const length = Math.max(a.length, b.length);
  let difference = a.length ^ b.length;
  for (let index = 0; index < length; index++) {
    difference |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }
  return difference === 0;
}

export function tokenFromQuery(url: URL | string): string | undefined {
  try {
    const parsed = typeof url === "string" ? new URL(url, "http://127.0.0.1") : url;
    const value = parsed.searchParams.get(PAGE_TOKEN_QUERY);
    return value !== null && value.length > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

export function tokenFromHeader(headers: Headers): string | undefined {
  const value = headers.get(PAGE_TOKEN_HEADER);
  return value !== null && value.length > 0 ? value : undefined;
}

export function tokenFromCookie(cookieHeader: string | null | undefined): string | undefined {
  if (typeof cookieHeader !== "string" || cookieHeader.length === 0) return undefined;

  for (const part of cookieHeader.split(";")) {
    const equals = part.indexOf("=");
    if (equals < 0) continue;
    if (part.slice(0, equals).trim() !== PAGE_TOKEN_COOKIE) continue;

    let value = part.slice(equals + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }
    try {
      value = decodeURIComponent(value);
    } catch {
      return undefined;
    }
    return value.length > 0 ? value : undefined;
  }

  return undefined;
}

/** Query first, then header, then cookie. */
export function extractPageToken(request: Request): string | undefined {
  return (
    tokenFromQuery(request.url) ??
    tokenFromHeader(request.headers) ??
    tokenFromCookie(request.headers.get("cookie"))
  );
}

/**
 * Cookie for a bearer token. Loopback is plain HTTP, so `Secure` would make
 * the cookie unusable; HttpOnly + SameSite=Strict still keep it out of scripts
 * and cross-site requests.
 */
export function pageTokenCookie(token: string): string {
  return `${PAGE_TOKEN_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict`;
}
