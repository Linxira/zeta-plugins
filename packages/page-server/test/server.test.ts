import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { startPageServer } from "../src/server";
import type { PageMount, PageServerHandle, PageServerOptions } from "../src/types";
import { baseUrl, makeTempDir, removeDir, writeFixture } from "./helpers";

const directories: string[] = [];
const handles: PageServerHandle[] = [];

function fixture(): { root: string; secret: string } {
  const directory = makeTempDir();
  directories.push(directory);
  const root = path.join(directory, "plugin");
  mkdirSync(root, { recursive: true });
  writeFixture(root, "index.html", "<!doctype html><title>demo</title><h1>demo page</h1>");
  writeFixture(root, "alternate.html", "<!doctype html><h1>alternate page</h1>");
  writeFixture(root, "app.js", "console.log('demo');");
  writeFixture(root, "blob.bin", new Uint8Array([0, 1, 2, 3]));
  writeFixture(root, "image.png", new Uint8Array([137, 80, 78, 71]));
  writeFixture(root, "nested/page.html", "<h1>nested</h1>");
  mkdirSync(path.join(root, "folder"));
  return { root, secret: writeFixture(directory, "secret.txt", "top secret") };
}

function start(
  mounts: PageMount[],
  token?: string,
  options: Pick<PageServerOptions, "host" | "allowForeignHost"> = {},
): PageServerHandle {
  const handle = startPageServer({
    port: 0,
    mounts,
    ...(token !== undefined ? { token } : {}),
    ...options,
  });
  handles.push(handle);
  return handle;
}

function demoMount(root: string, auth: PageMount["auth"] = "none"): PageMount {
  return { pluginId: "demo", root, entry: "index.html", auth };
}

afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.stop();
  for (const directory of directories.splice(0)) removeDir(directory);
});

describe("health and status", () => {
  test("reports health without authentication", async () => {
    const { root } = fixture();
    const handle = start([demoMount(root, "token")], "secret-token");

    const response = await fetch(`${baseUrl(handle.port)}/healthz`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  test("lists mounts without leaking tokens or roots", async () => {
    const { root } = fixture();
    const handle = start([demoMount(root, "token")], "super-secret-token");

    const response = await fetch(`${baseUrl(handle.port)}/status`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      ok: boolean;
      host: string;
      port: number;
      plugins: Array<{ pluginId: string; entry: string; auth: string }>;
    };
    expect(body.ok).toBe(true);
    expect(body.host).toBe("127.0.0.1");
    expect(body.port).toBe(handle.port);
    expect(body.plugins).toEqual([{ pluginId: "demo", entry: "index.html", auth: "token" }]);

    const raw = JSON.stringify(body);
    expect(raw).not.toContain("super-secret-token");
    expect(raw).not.toContain(root);
  });

  test("returns 405 for non-read methods on API routes", async () => {
    const { root } = fixture();
    const handle = start([demoMount(root)]);
    for (const pathname of ["/healthz", "/status", "/plugins/demo"]) {
      const response = await fetch(`${baseUrl(handle.port)}${pathname}`, { method: "POST" });
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("GET, HEAD");
    }
  });
});

describe("host header protection", () => {
  function health(handle: PageServerHandle, host: string): Promise<Response> {
    return fetch(`${baseUrl(handle.port)}/healthz`, { headers: { host } });
  }

  test("accepts loopback Host headers on a loopback binding", async () => {
    const { root } = fixture();
    const handle = start([demoMount(root)]);

    for (const host of [
      "127.0.0.1",
      `127.0.0.1:${handle.port}`,
      "127.0.0.2",
      "localhost",
      `localhost:${handle.port}`,
      "LOCALHOST",
      "app.localhost",
      "localhost.",
      "[::1]",
      `[::1]:${handle.port}`,
      "[::ffff:127.0.0.1]",
    ]) {
      const response = await health(handle, host);
      expect(response.status).toBe(200);
    }
  });

  test("rejects foreign Host headers", async () => {
    const { root } = fixture();
    const handle = start([demoMount(root)]);

    for (const host of [
      "evil.example",
      `evil.example:${handle.port}`,
      "localhost.evil.example",
      "127.0.0.1.evil.example",
      "127.0.0.1@evil.example",
      "[::2]",
    ]) {
      const response = await health(handle, host);
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "forbidden" });
    }
  });

  test("protects health, status, and plugin pages", async () => {
    const { root } = fixture();
    const handle = start([demoMount(root)]);

    for (const pathname of ["/healthz", "/status", "/plugins/demo", "/plugins/demo/index.html"]) {
      const response = await fetch(`${baseUrl(handle.port)}${pathname}`, {
        headers: { host: "evil.example" },
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "forbidden" });
    }
  });

  test("rejects empty and malformed Host headers", async () => {
    const { root } = fixture();
    const handle = start([demoMount(root)]);

    for (const host of ["", "localhost:", "localhost:not-a-port", "[::1"]) {
      const response = await health(handle, host);
      expect(response.status).toBe(403);
    }
  });

  test("allowForeignHost disables the check", async () => {
    const { root } = fixture();
    const handle = start([demoMount(root)], undefined, { allowForeignHost: true });

    expect((await health(handle, "evil.example")).status).toBe(200);
    const page = await fetch(`${baseUrl(handle.port)}/plugins/demo/index.html`, {
      headers: { host: "evil.example" },
    });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("demo page");
  });

  test("skips the check for non-loopback bindings", async () => {
    const { root } = fixture();
    const handle = start([demoMount(root)], undefined, { host: "0.0.0.0" });

    expect((await health(handle, "evil.example")).status).toBe(200);
  });
});

describe("static pages", () => {
  test("serves the entry with security and cache headers", async () => {
    const { root } = fixture();
    const handle = start([demoMount(root)]);

    const response = await fetch(handle.urlFor("demo"));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
    expect(response.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(response.headers.get("permissions-policy")).toContain("camera=()");
    expect(await response.text()).toContain("demo page");
  });

  test("serves nested files with mapped types and asset caching", async () => {
    const { root } = fixture();
    const handle = start([demoMount(root)]);

    const nested = await fetch(handle.urlFor("demo", "nested/page.html"));
    expect(nested.status).toBe(200);
    expect(await nested.text()).toContain("nested");

    const script = await fetch(handle.urlFor("demo", "app.js"));
    expect(script.status).toBe(200);
    expect(script.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(script.headers.get("cache-control")).toBe("private, max-age=3600");

    const image = await fetch(handle.urlFor("demo", "image.png"));
    expect(image.status).toBe(200);
    expect(image.headers.get("content-type")).toBe("image/png");
    expect([...new Uint8Array(await image.arrayBuffer())]).toEqual([137, 80, 78, 71]);

    const binary = await fetch(handle.urlFor("demo", "blob.bin"));
    expect(binary.headers.get("content-type")).toBe("application/octet-stream");
  });

  test("returns stable URLs and rejects unsafe urlFor paths", () => {
    const { root } = fixture();
    const handle = start([demoMount(root)]);

    expect(handle.urlFor("demo")).toBe(handle.urlFor("demo"));
    expect(handle.urlFor("demo")).toBe(
      `${baseUrl(handle.port)}/plugins/demo/index.html`,
    );
    expect(handle.urlFor("demo", "app.js")).toBe(
      `${baseUrl(handle.port)}/plugins/demo/app.js`,
    );
    expect(() => handle.urlFor("demo", "../secret.txt")).toThrow(TypeError);
    expect(() => handle.urlFor("missing")).toThrow();
  });

  test("supports HEAD and OPTIONS preflight", async () => {
    const { root } = fixture();
    const handle = start([demoMount(root)]);

    const head = await fetch(handle.urlFor("demo"), { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-type")).toContain("text/html");
    expect(await head.text()).toBe("");

    const options = await fetch(handle.urlFor("demo"), { method: "OPTIONS" });
    expect(options.status).toBe(204);
    expect(options.headers.get("access-control-allow-origin")).toBeNull();
    expect(options.headers.get("allow")).toBeNull();
    expect(options.headers.get("cross-origin-resource-policy")).toBe("same-origin");
  });
});

describe("token auth", () => {
  test("accepts query, header, and cookie tokens; sets an HttpOnly cookie", async () => {
    const { root } = fixture();
    const token = "page-token-123";
    const handle = start([demoMount(root, "token")], token);
    const url = handle.urlFor("demo");
    expect(url).toContain(`?token=${token}`);

    const unauthenticated = await fetch(`${baseUrl(handle.port)}/plugins/demo/index.html`);
    expect(unauthenticated.status).toBe(403);

    const wrong = await fetch(`${baseUrl(handle.port)}/plugins/demo/index.html?token=nope`);
    expect(wrong.status).toBe(403);
    expect(wrong.headers.get("set-cookie")).toBeNull();

    const byQuery = await fetch(url);
    expect(byQuery.status).toBe(200);
    const cookie = byQuery.headers.get("set-cookie");
    expect(cookie).toContain("zeta_page_token=page-token-123");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Strict");
    expect(cookie).toContain("Path=/");

    const byHeader = await fetch(`${baseUrl(handle.port)}/plugins/demo/index.html`, {
      headers: { "x-zeta-page-token": token },
    });
    expect(byHeader.status).toBe(200);

    const byCookie = await fetch(`${baseUrl(handle.port)}/plugins/demo/index.html`, {
      headers: { cookie: `zeta_page_token=${token}` },
    });
    expect(byCookie.status).toBe(200);
  });

  test("generates a token when a token mount has none", async () => {
    const { root } = fixture();
    const handle = start([demoMount(root, "token")]);
    const url = handle.urlFor("demo");
    const token = new URL(url).searchParams.get("token");
    expect(token).not.toBeNull();
    expect(token!.length).toBeGreaterThanOrEqual(32);

    expect((await fetch(url)).status).toBe(200);
    expect((await fetch(`${baseUrl(handle.port)}/plugins/demo/index.html`)).status).toBe(403);
  });

  test("does not add a token parameter to open mounts", () => {
    const { root } = fixture();
    const handle = start([demoMount(root)]);
    expect(handle.urlFor("demo")).not.toContain("token=");
  });
});

describe("mount lifecycle and failures", () => {
  test("mounts, replaces, and unmounts while running", async () => {
    const { root } = fixture();
    const handle = start([]);

    expect(() => handle.urlFor("demo")).toThrow();
    const before = await fetch(`${baseUrl(handle.port)}/plugins/demo`);
    expect(before.status).toBe(404);

    handle.mount(demoMount(root));
    const page = await fetch(handle.urlFor("demo"));
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("demo page");

    handle.mount({ pluginId: "demo", root, entry: "alternate.html", auth: "none" });
    const replaced = await fetch(handle.urlFor("demo"));
    expect(await replaced.text()).toContain("alternate page");

    expect(handle.unmount("demo")).toBe(true);
    expect(handle.unmount("demo")).toBe(false);
    expect((await fetch(`${baseUrl(handle.port)}/plugins/demo`)).status).toBe(404);
    expect(() => handle.urlFor("demo")).toThrow();
  });

  test("rejects invalid mounts", () => {
    const { root } = fixture();
    const handle = start([]);

    expect(() =>
      handle.mount({ pluginId: "../bad", root, entry: "index.html" }),
    ).toThrow(TypeError);
    expect(() =>
      handle.mount({ pluginId: "bad", root: path.join(root, "missing"), entry: "index.html" }),
    ).toThrow();
    expect(() =>
      handle.mount({ pluginId: "bad", root, entry: "../secret.txt" }),
    ).toThrow();
    expect(() =>
      handle.mount({ pluginId: "bad", root, entry: "missing.html" }),
    ).toThrow();
    expect(() =>
      handle.mount({ pluginId: "demo", root, entry: "index.html", auth: "sometimes" as never }),
    ).toThrow(TypeError);
  });

  test("falls back when the requested port is occupied", async () => {
    const { root } = fixture();
    const blocker = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open() {},
        close() {},
        data() {},
        error() {},
      },
    });

    try {
      const handle = startPageServer({
        port: blocker.port,
        mounts: [demoMount(root)],
      });
      handles.push(handle);
      expect(handle.port).not.toBe(blocker.port);
      expect(handle.port).toBeGreaterThan(0);
      expect((await fetch(`${baseUrl(handle.port)}/healthz`)).status).toBe(200);
    } finally {
      blocker.stop(true);
    }
  });

  test("rejects invalid initial options before binding", () => {
    const { root } = fixture();
    expect(() =>
      startPageServer({
        port: 0,
        mounts: [{ pluginId: "demo", root: path.join(root, "missing"), entry: "index.html" }],
      }),
    ).toThrow();
    expect(() =>
      startPageServer({ port: 0, token: "" }),
    ).toThrow(TypeError);
    expect(() => startPageServer({ port: 0, allowForeignHost: "yes" as never })).toThrow(
      TypeError,
    );
    expect(() => startPageServer({ port: 70000 })).toThrow(RangeError);
  });
});

describe("routing failures", () => {
  test("returns 404 for unknown plugins and directories without listing them", async () => {
    const { root } = fixture();
    const handle = start([demoMount(root)]);

    expect((await fetch(`${baseUrl(handle.port)}/plugins/unknown`)).status).toBe(404);
    expect((await fetch(`${baseUrl(handle.port)}/not-a-route`)).status).toBe(404);
    expect((await fetch(`${baseUrl(handle.port)}/plugins/demo/folder`)).status).toBe(404);
    expect((await fetch(`${baseUrl(handle.port)}/plugins/demo/missing.js`)).status).toBe(404);
  });

  test("blocks traversal attempts without exposing files outside the root", async () => {
    const { root } = fixture();
    const handle = start([demoMount(root)]);

    for (const pathname of [
      "/plugins/demo/%2e%2e/secret.txt",
      "/plugins/demo/%2e%2e%2fsecret.txt",
      "/plugins/demo/%2Fetc%2Fpasswd",
    ]) {
      const response = await fetch(`${baseUrl(handle.port)}${pathname}`);
      expect([403, 404]).toContain(response.status);
      const text = await response.text();
      expect(text).not.toContain("top secret");
    }
  });
});
