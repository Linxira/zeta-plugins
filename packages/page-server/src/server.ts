import { statSync } from "node:fs";
import type { Stats } from "node:fs";
import path from "node:path";
import { isLoopbackHost, isLoopbackHostHeader } from "./host";
import { mimeTypeForPath } from "./mime";
import { isValidPluginId, normalizeRelativePath, resolveStaticPath } from "./paths";
import { PortBroker } from "./port-broker";
import {
  constantTimeEqual,
  createPageToken,
  PAGE_TOKEN_QUERY,
  pageTokenCookie,
  tokenFromCookie,
  tokenFromHeader,
  tokenFromQuery,
} from "./token";
import type { PageAuth, PageMount, PageServerHandle, PageServerOptions } from "./types";

export const DEFAULT_PAGE_SERVER_HOST = "127.0.0.1";
export const DEFAULT_PAGE_SERVER_PORT = 43110;

const PLUGIN_ROUTE_PREFIX = "/plugins/";
const ALLOWED_METHODS = "GET, HEAD";

/**
 * Base URL for a bound server. Wildcard bind addresses are replaced with a
 * loopback address so the generated URL is usable; IPv6 literals get brackets.
 */
export function formatPageServerBaseUrl(host: string, port: number): string {
  return `http://${formatUrlHost(host)}:${port}`;
}

function formatUrlHost(host: string): string {
  let bare = host;
  if (bare.startsWith("[") && bare.endsWith("]")) bare = bare.slice(1, -1);
  if (bare === "0.0.0.0") return "127.0.0.1";
  if (bare === "::" || bare === "0:0:0:0:0:0:0:0") return "[::1]";
  return bare.includes(":") ? `[${bare}]` : bare;
}

interface ResolvedMount {
  readonly pluginId: string;
  readonly root: string;
  readonly entry: string;
  readonly auth: PageAuth;
}

interface PageHttpServer {
  readonly port: number;
  stop(closeActiveConnections?: boolean): Promise<void> | void;
}

const SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "content-security-policy": [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "media-src 'self' data: blob:",
    "connect-src 'self'",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'none'",
  ].join("; "),
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
});

function responseHeaders(extra: Readonly<Record<string, string>> = {}): Headers {
  const headers = new Headers(SECURITY_HEADERS);
  for (const [name, value] of Object.entries(extra)) headers.set(name, value);
  return headers;
}

function jsonResponse(
  method: string,
  status: number,
  body: unknown,
  extra: Readonly<Record<string, string>> = {},
): Response {
  return new Response(method === "HEAD" ? null : JSON.stringify(body), {
    status,
    headers: responseHeaders({
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extra,
    }),
  });
}

function emptyResponse(status: number, extra: Readonly<Record<string, string>> = {}): Response {
  return new Response(null, { status, headers: responseHeaders(extra) });
}

function methodNotAllowed(method: string): Response {
  return jsonResponse(method, 405, { error: "method_not_allowed" }, { allow: ALLOWED_METHODS });
}

function notFound(method: string): Response {
  return jsonResponse(method, 404, { error: "not_found" });
}

function forbidden(method: string): Response {
  return jsonResponse(method, 403, { error: "forbidden" });
}

function resolveMount(input: PageMount): ResolvedMount {
  if (!isValidPluginId(input.pluginId)) {
    throw new TypeError(`Invalid plugin id: ${String(input.pluginId)}`);
  }
  if (typeof input.root !== "string" || input.root.length === 0) {
    throw new TypeError(`Plugin "${input.pluginId}" is missing a root directory`);
  }

  const root = path.resolve(input.root);
  let stats: Stats;
  try {
    stats = statSync(root);
  } catch {
    throw new Error(`Plugin root does not exist: ${root}`);
  }
  if (!stats.isDirectory()) throw new Error(`Plugin root is not a directory: ${root}`);

  const entry = normalizeRelativePath(input.entry, { decode: false });
  if (!entry.ok) {
    throw new TypeError(`Invalid page entry for "${input.pluginId}": ${entry.reason}`);
  }
  const entryFile = resolveStaticPath(root, entry.path, { decode: false });
  if (!entryFile.ok) {
    throw new Error(`Page entry is not a readable file for "${input.pluginId}": ${entry.path}`);
  }

  const auth = input.auth ?? "none";
  if (auth !== "none" && auth !== "token") {
    throw new TypeError(`Unsupported auth mode for "${input.pluginId}": ${String(auth)}`);
  }

  return { pluginId: input.pluginId, root, entry: entry.path, auth };
}

/**
 * Start a loopback page server. Binding is synchronous; if the preferred port
 * is occupied the broker walks the fallback range and then an ephemeral port.
 * The returned handle keeps a broker lease until `stop()` resolves.
 */
export function startPageServer(options: PageServerOptions = {}): PageServerHandle {
  const host = (options.host ?? DEFAULT_PAGE_SERVER_HOST).trim();
  if (host.length === 0) throw new TypeError("host must be a non-empty string");

  const requestedPort = options.port ?? DEFAULT_PAGE_SERVER_PORT;
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new RangeError("port must be an integer in 0..65535");
  }

  if (options.token !== undefined) {
    if (typeof options.token !== "string" || options.token.length === 0) {
      throw new TypeError("token must be a non-empty string when provided");
    }
  }

  if (
    options.allowForeignHost !== undefined &&
    typeof options.allowForeignHost !== "boolean"
  ) {
    throw new TypeError("allowForeignHost must be a boolean when provided");
  }

  // Loopback binds are reachable from any web page through DNS rebinding, so
  // a loopback Host header is required unless the operator opts out or binds
  // to a non-loopback interface on purpose.
  const enforceLoopbackHost =
    options.allowForeignHost !== true && isLoopbackHost(host);

  const mounts = new Map<string, ResolvedMount>();
  for (const mount of options.mounts ?? []) {
    const resolved = resolveMount(mount);
    mounts.set(resolved.pluginId, resolved);
  }

  let token = options.token;
  if (token === undefined && [...mounts.values()].some((mount) => mount.auth === "token")) {
    token = createPageToken();
  }

  let boundPort = 0;
  let leased = false;
  const broker = new PortBroker({ host });

  const route = (request: Request): Response => {
    const method = request.method.toUpperCase();
    if (enforceLoopbackHost && !isLoopbackHostHeader(request.headers.get("host"))) {
      return forbidden(method);
    }

    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return jsonResponse(method, 400, { error: "bad_request" });
    }

    if (method === "OPTIONS") return emptyResponse(204);
    const pathname = url.pathname;

    if (pathname === "/healthz") {
      if (method !== "GET" && method !== "HEAD") return methodNotAllowed(method);
      return jsonResponse(method, 200, { ok: true });
    }

    if (pathname === "/status") {
      if (method !== "GET" && method !== "HEAD") return methodNotAllowed(method);
      return jsonResponse(method, 200, {
        ok: true,
        host,
        port: boundPort,
        plugins: [...mounts.values()]
          .sort((a, b) => a.pluginId.localeCompare(b.pluginId))
          .map((mount) => ({
            pluginId: mount.pluginId,
            entry: mount.entry,
            auth: mount.auth,
          })),
      });
    }

    if (!pathname.startsWith(PLUGIN_ROUTE_PREFIX)) return notFound(method);

    const rest = pathname.slice(PLUGIN_ROUTE_PREFIX.length);
    const separator = rest.indexOf("/");
    const rawPluginId = separator < 0 ? rest : rest.slice(0, separator);

    let pluginId: string;
    try {
      pluginId = decodeURIComponent(rawPluginId);
    } catch {
      return notFound(method);
    }

    if (!isValidPluginId(pluginId)) return notFound(method);
    const mount = mounts.get(pluginId);
    if (!mount) return notFound(method);
    if (method !== "GET" && method !== "HEAD") return methodNotAllowed(method);

    let setCookie: string | undefined;
    if (mount.auth === "token") {
      if (token === undefined) return forbidden(method);

      const queryToken = tokenFromQuery(url);
      const provided = [
        queryToken,
        tokenFromHeader(request.headers),
        tokenFromCookie(request.headers.get("cookie")),
      ];
      if (!provided.some((candidate) => constantTimeEqual(candidate, token))) {
        return forbidden(method);
      }
      if (queryToken !== undefined && constantTimeEqual(queryToken, token)) {
        setCookie = pageTokenCookie(token);
      }
    }

    const relative = separator < 0 ? "" : rest.slice(separator + 1);
    const resolved =
      relative.length === 0
        ? resolveStaticPath(mount.root, mount.entry, { decode: false })
        : resolveStaticPath(mount.root, relative, { decode: true });

    if (!resolved.ok) {
      return resolved.reason === "missing" || resolved.reason === "not-file"
        ? notFound(method)
        : forbidden(method);
    }

    const contentType = mimeTypeForPath(resolved.path);
    const cacheControl = contentType.startsWith("text/html")
      ? "no-store"
      : "private, max-age=3600";
    const headers = responseHeaders({
      "content-type": contentType,
      "cache-control": cacheControl,
      ...(setCookie !== undefined ? { "set-cookie": setCookie } : {}),
    });

    if (method === "HEAD") return new Response(null, { status: 200, headers });
    return new Response(Bun.file(resolved.path), { status: 200, headers });
  };

  const requestHandler = (request: Request): Response => {
    try {
      return route(request);
    } catch {
      return jsonResponse(request.method, 500, { error: "internal_error" });
    }
  };

  const serve = (port: number): PageHttpServer =>
    Bun.serve({
      hostname: host,
      port,
      fetch: requestHandler,
      error: () => jsonResponse("GET", 500, { error: "internal_error" }),
    });

  let server: PageHttpServer | undefined;
  if (requestedPort === 0) {
    server = serve(0);
    boundPort = server.port;
  } else {
    let lastError: unknown;
    for (let attempt = 0; attempt < 8 && server === undefined; attempt++) {
      const candidate = broker.acquire(attempt === 0 ? requestedPort : undefined);
      try {
        server = serve(candidate);
        boundPort = server.port;
        leased = boundPort === candidate;
        if (!leased) broker.release(candidate);
      } catch (error) {
        lastError = error;
        broker.release(candidate);
      }
    }
    if (server === undefined) {
      // Last resort: let the OS pick a free port without the broker. This only
      // happens if racing processes take every probed port.
      try {
        server = serve(0);
        boundPort = server.port;
      } catch {
        throw lastError instanceof Error
          ? lastError
          : new Error("Unable to bind the page server to a port");
      }
    }
  }

  if (!server) throw new Error("Unable to start the page server");
  const boundServer = server;
  let stopped = false;

  return {
    host,
    port: boundPort,
    urlFor(pluginId: string, pagePath?: string): string {
      const mount = mounts.get(pluginId);
      if (!mount) throw new Error(`Unknown plugin mount: ${pluginId}`);

      const target = pagePath === undefined || pagePath.length === 0 ? mount.entry : pagePath;
      const normalized = normalizeRelativePath(target, { decode: false });
      if (!normalized.ok) {
        throw new TypeError(`Invalid page path for "${pluginId}": ${normalized.reason}`);
      }

      const encodedPath = normalized.path.split("/").map(encodeURIComponent).join("/");
      let url = `${formatPageServerBaseUrl(host, boundPort)}${PLUGIN_ROUTE_PREFIX}${encodeURIComponent(pluginId)}/${encodedPath}`;
      if (mount.auth === "token") {
        if (token === undefined) throw new Error(`Token mount "${pluginId}" has no token`);
        url += `?${PAGE_TOKEN_QUERY}=${encodeURIComponent(token)}`;
      }
      return url;
    },
    mount(mount: PageMount): void {
      if (stopped) throw new Error("Cannot mount onto a stopped page server");
      const resolved = resolveMount(mount);
      mounts.set(resolved.pluginId, resolved);
      if (token === undefined && resolved.auth === "token") token = createPageToken();
    },
    unmount(pluginId: string): boolean {
      return mounts.delete(pluginId);
    },
    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      try {
        await boundServer.stop(true);
      } finally {
        if (leased) broker.release(boundPort);
      }
    },
  };
}
