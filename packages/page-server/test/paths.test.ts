import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync } from "node:fs";
import path from "node:path";
import {
  isSafeRelativePath,
  isValidPluginId,
  normalizeRelativePath,
  resolveStaticPath,
} from "../src/paths";
import { makeTempDir, removeDir, writeFixture } from "./helpers";

const directories: string[] = [];

function fixture(): { root: string; outside: string } {
  const directory = makeTempDir();
  directories.push(directory);
  const root = path.join(directory, "plugin");
  mkdirSync(root, { recursive: true });
  mkdirSync(path.join(root, "assets"), { recursive: true });
  writeFixture(root, "index.html", "<!doctype html>");
  writeFixture(root, "assets/app.js", "console.log('app')");
  mkdirSync(path.join(root, "folder"));
  return { root, outside: writeFixture(directory, "secret.txt", "secret") };
}

afterEach(() => {
  for (const directory of directories.splice(0)) removeDir(directory);
});

describe("normalizeRelativePath", () => {
  test("accepts nested relative paths", () => {
    expect(normalizeRelativePath("assets/app.js")).toEqual({ ok: true, path: "assets/app.js" });
    expect(normalizeRelativePath("pages/a%20b.html")).toEqual({
      ok: true,
      path: "pages/a b.html",
    });
  });

  test("can keep percent sequences literal for filesystem-shaped paths", () => {
    expect(normalizeRelativePath("pages/a%20b.html", { decode: false })).toEqual({
      ok: true,
      path: "pages/a%20b.html",
    });
  });

  test("rejects empty, absolute, drive, and backslash paths", () => {
    expect(normalizeRelativePath("")).toEqual({ ok: false, reason: "empty" });
    expect(normalizeRelativePath("/etc/passwd")).toEqual({ ok: false, reason: "absolute" });
    expect(normalizeRelativePath("C:/Windows")).toEqual({ ok: false, reason: "drive" });
    expect(normalizeRelativePath("folder/C:/Windows")).toEqual({ ok: false, reason: "drive" });
    expect(normalizeRelativePath("folder\\file.js")).toEqual({ ok: false, reason: "invalid" });
  });

  test("rejects traversal, encoded traversal, and encoded separators", () => {
    expect(normalizeRelativePath("..")).toEqual({ ok: false, reason: "outside" });
    expect(normalizeRelativePath("../secret.txt")).toEqual({ ok: false, reason: "outside" });
    expect(normalizeRelativePath("a/../../secret.txt")).toEqual({ ok: false, reason: "outside" });
    expect(normalizeRelativePath("%2e%2e/secret.txt")).toEqual({ ok: false, reason: "outside" });
    expect(normalizeRelativePath("a/%2e%2e/secret.txt")).toEqual({ ok: false, reason: "outside" });
    expect(normalizeRelativePath("a%2fb.js")).toEqual({ ok: false, reason: "invalid" });
    expect(normalizeRelativePath("a%5cb.js")).toEqual({ ok: false, reason: "invalid" });
    expect(normalizeRelativePath("a%2eb")).toEqual({ ok: true, path: "a.b" });
  });

  test("rejects NUL, controls, empty segments, and dot segments", () => {
    expect(normalizeRelativePath("a%00b")).toEqual({ ok: false, reason: "invalid" });
    expect(normalizeRelativePath("a%0ab")).toEqual({ ok: false, reason: "invalid" });
    expect(normalizeRelativePath("a//b")).toEqual({ ok: false, reason: "invalid" });
    expect(normalizeRelativePath("a/")).toEqual({ ok: false, reason: "invalid" });
    expect(normalizeRelativePath("./a")).toEqual({ ok: false, reason: "invalid" });
    expect(normalizeRelativePath("%2e/a")).toEqual({ ok: false, reason: "invalid" });
  });

  test("rejects malformed percent escapes", () => {
    expect(normalizeRelativePath("bad%zz")).toEqual({ ok: false, reason: "invalid" });
    expect(normalizeRelativePath("bad%2")).toEqual({ ok: false, reason: "invalid" });
  });
});

describe("resolveStaticPath", () => {
  test("resolves regular files inside the root", () => {
    const { root } = fixture();
    const resolved = resolveStaticPath(root, "assets/app.js");
    expect(resolved.ok).toBe(true);
    if (resolved.ok) expect(resolved.path.endsWith(path.join("assets", "app.js"))).toBe(true);
  });

  test("rejects traversal even when the target exists", () => {
    const { root } = fixture();
    expect(resolveStaticPath(root, "../secret.txt")).toEqual({ ok: false, reason: "outside" });
    expect(resolveStaticPath(root, "%2e%2e/secret.txt")).toEqual({ ok: false, reason: "outside" });
  });

  test("rejects directories, missing files, and missing roots", () => {
    const { root } = fixture();
    expect(resolveStaticPath(root, "folder")).toEqual({ ok: false, reason: "not-file" });
    expect(resolveStaticPath(root, "missing.js")).toEqual({ ok: false, reason: "missing" });
    expect(resolveStaticPath(path.join(root, "nope"), "index.html")).toEqual({
      ok: false,
      reason: "missing",
    });
  });

  test("rejects symlinks that escape the root", () => {
    const { root, outside } = fixture();
    const link = path.join(root, "escape.txt");
    try {
      symlinkSync(outside, link);
    } catch {
      return; // Windows may require elevated privileges to create symlinks.
    }
    expect(resolveStaticPath(root, "escape.txt")).toEqual({ ok: false, reason: "outside" });
  });

  test("treats percent sequences literally when asked", () => {
    const { root } = fixture();
    writeFixture(root, "literal%20name.txt", "literal");
    expect(resolveStaticPath(root, "literal%20name.txt", { decode: false }).ok).toBe(true);
    expect(resolveStaticPath(root, "literal%20name.txt", { decode: true }).ok).toBe(false);
  });
});

describe("identifiers", () => {
  test("validates plugin ids and safe relative paths", () => {
    expect(isValidPluginId("companion")).toBe(true);
    expect(isValidPluginId("notes-whiteboard")).toBe(true);
    expect(isValidPluginId("a.b_c-1")).toBe(true);
    expect(isValidPluginId("")).toBe(false);
    expect(isValidPluginId("../demo")).toBe(false);
    expect(isValidPluginId("demo/evil")).toBe(false);
    expect(isValidPluginId("-demo")).toBe(false);
    expect(isValidPluginId("x".repeat(65))).toBe(false);
    expect(isSafeRelativePath("pages/a.html")).toBe(true);
    expect(isSafeRelativePath("../a.html")).toBe(false);
  });
});
