import { describe, expect, test } from "bun:test";
import {
  constantTimeEqual,
  createPageToken,
  extractPageToken,
  PAGE_TOKEN_COOKIE,
  PAGE_TOKEN_HEADER,
  pageTokenCookie,
  tokenFromCookie,
  tokenFromHeader,
  tokenFromQuery,
} from "../src/token";

describe("createPageToken", () => {
  test("produces independent URL-safe tokens", () => {
    const first = createPageToken();
    const second = createPageToken();
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(second).toMatch(/^[0-9a-f]{64}$/);
    expect(first).not.toBe(second);
    expect(createPageToken(16)).toMatch(/^[0-9a-f]{32}$/);
  });

  test("refuses weak token lengths", () => {
    expect(() => createPageToken(8)).toThrow(RangeError);
    expect(() => createPageToken(16.5)).toThrow(RangeError);
  });
});

describe("constantTimeEqual", () => {
  test("accepts only equal non-empty tokens", () => {
    expect(constantTimeEqual("token", "token")).toBe(true);
    expect(constantTimeEqual("token", "tokens")).toBe(false);
    expect(constantTimeEqual("token", "tokeN")).toBe(false);
    expect(constantTimeEqual("", "")).toBe(false);
    expect(constantTimeEqual("token", "")).toBe(false);
    expect(constantTimeEqual(undefined, "token")).toBe(false);
    expect(constantTimeEqual(null, null)).toBe(false);
  });
});

describe("token extraction", () => {
  test("reads query values from strings and URLs", () => {
    expect(tokenFromQuery("http://127.0.0.1/plugins/demo/?token=abc")).toBe("abc");
    expect(tokenFromQuery(new URL("http://127.0.0.1/?token=xyz&other=1"))).toBe("xyz");
    expect(tokenFromQuery("http://127.0.0.1/?token=")).toBeUndefined();
    expect(tokenFromQuery("http://127.0.0.1/")).toBeUndefined();
  });

  test("reads the dedicated header case-insensitively", () => {
    expect(tokenFromHeader(new Headers({ [PAGE_TOKEN_HEADER]: "abc" }))).toBe("abc");
    expect(tokenFromHeader(new Headers())).toBeUndefined();
  });

  test("reads only the page token cookie", () => {
    expect(tokenFromCookie(`${PAGE_TOKEN_COOKIE}=abc`)).toBe("abc");
    expect(tokenFromCookie(`theme=dark; ${PAGE_TOKEN_COOKIE}=abc; other=1`)).toBe("abc");
    expect(tokenFromCookie(`${PAGE_TOKEN_COOKIE}=a%20b`)).toBe("a b");
    expect(tokenFromCookie(`${PAGE_TOKEN_COOKIE}="abc"`)).toBe("abc");
    expect(tokenFromCookie("theme=dark")).toBeUndefined();
    expect(tokenFromCookie(undefined)).toBeUndefined();
    expect(tokenFromCookie(`${PAGE_TOKEN_COOKIE}=`)).toBeUndefined();
    expect(tokenFromCookie(`${PAGE_TOKEN_COOKIE}=%zz`)).toBeUndefined();
  });

  test("extracts query before header before cookie", () => {
    const request = new Request("http://127.0.0.1/plugins/demo/?token=query", {
      headers: { [PAGE_TOKEN_HEADER]: "header", cookie: `${PAGE_TOKEN_COOKIE}=cookie` },
    });
    expect(extractPageToken(request)).toBe("query");
  });

  test("builds a HttpOnly SameSite=Strict cookie", () => {
    const cookie = pageTokenCookie("a b");
    expect(cookie).toContain(`${PAGE_TOKEN_COOKIE}=a%20b`);
    expect(cookie).toContain("Path=/");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Strict");
    expect(cookie).not.toContain("Secure");
  });
});
