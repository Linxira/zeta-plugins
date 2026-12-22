import { isIP } from "node:net";

const LOCALHOST = "localhost";
const LOCALHOST_SUFFIX = ".localhost";

/**
 * Whether a hostname or bind address designates the loopback interface.
 *
 * Accepts `localhost` in any case (with an optional trailing dot), names under
 * `.localhost` (RFC 6761), the IPv4 loopback range `127.0.0.0/8`, IPv6 `::1`,
 * and IPv4-mapped IPv6 loopback addresses. Everything else is foreign.
 */
export function isLoopbackHost(host: string): boolean {
  let value = host.trim().toLowerCase();
  if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1);
  if (value.endsWith(".")) value = value.slice(0, -1);

  if (value === LOCALHOST) return true;
  if (value.length > LOCALHOST_SUFFIX.length && value.endsWith(LOCALHOST_SUFFIX)) return true;

  const family = isIP(value);
  if (family === 4) return value.startsWith("127.");
  if (family !== 6) return false;

  let canonical: string;
  try {
    canonical = new URL(`http://[${value}]/`).hostname.slice(1, -1);
  } catch {
    return false;
  }
  return (
    canonical === "::1" ||
    /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(canonical)
  );
}

/**
 * Hostname portion of a `Host` header authority, without the port. IPv6
 * literals keep their brackets. Returns `undefined` for empty or malformed
 * authorities such as `:80`, `localhost:`, `localhost:abc`, or `[::1`.
 */
export function hostnameFromHostHeader(value: string): string | undefined {
  const authority = value.trim();
  if (authority.length === 0) return undefined;

  if (authority.startsWith("[")) {
    const end = authority.indexOf("]");
    if (end < 0) return undefined;
    const suffix = authority.slice(end + 1);
    if (suffix.length > 0 && !isPortSuffix(suffix)) return undefined;
    return authority.slice(0, end + 1);
  }

  const colon = authority.indexOf(":");
  if (colon < 0) return authority;
  if (colon === 0 || authority.indexOf(":", colon + 1) >= 0) return undefined;
  if (!isPortSuffix(authority.slice(colon))) return undefined;
  return authority.slice(0, colon);
}

function isPortSuffix(value: string): boolean {
  if (!/^:\d{1,5}$/.test(value)) return false;
  return Number(value.slice(1)) <= 65535;
}

/**
 * Whether a request may reach a loopback-bound server based on its `Host`
 * header.
 *
 * A missing header is allowed: it cannot name an attacker-controlled domain,
 * and Bun rejects HTTP/1.1 requests without a host before they reach the
 * handler. Empty or malformed values are rejected because they cannot carry a
 * verifiable loopback name.
 */
export function isLoopbackHostHeader(value: string | null): boolean {
  if (value === null) return true;
  const hostname = hostnameFromHostHeader(value);
  return hostname !== undefined && isLoopbackHost(hostname);
}
