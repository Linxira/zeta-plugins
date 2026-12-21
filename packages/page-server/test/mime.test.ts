import { describe, expect, test } from "bun:test";
import { DEFAULT_MIME_TYPE, mimeTypeForPath } from "../src/mime";

describe("mimeTypeForPath", () => {
  test("maps supported page asset types", () => {
    const cases: Array<[string, string]> = [
      ["index.html", "text/html; charset=utf-8"],
      ["app.js", "text/javascript; charset=utf-8"],
      ["theme.css", "text/css; charset=utf-8"],
      ["data.json", "application/json; charset=utf-8"],
      ["pixel.png", "image/png"],
      ["photo.jpg", "image/jpeg"],
      ["photo.jpeg", "image/jpeg"],
      ["photo.webp", "image/webp"],
      ["icon.svg", "image/svg+xml"],
      ["font.woff2", "font/woff2"],
      ["module.wasm", "application/wasm"],
      ["model.glb", "model/gltf-binary"],
      ["avatar.vrm", "model/gltf-binary"],
      ["blob.bin", "application/octet-stream"],
    ];
    for (const [file, expected] of cases) expect(mimeTypeForPath(file)).toBe(expected);
  });

  test("is case-insensitive and path-aware", () => {
    expect(mimeTypeForPath("C:\\plugins\\demo\\PAGE.HTML")).toBe("text/html; charset=utf-8");
    expect(mimeTypeForPath("assets/PHOTO.JPEG")).toBe("image/jpeg");
  });

  test("falls back for unknown, missing, and dotfile extensions", () => {
    expect(mimeTypeForPath("README.md")).toBe(DEFAULT_MIME_TYPE);
    expect(mimeTypeForPath("LICENSE")).toBe(DEFAULT_MIME_TYPE);
    expect(mimeTypeForPath(".env")).toBe(DEFAULT_MIME_TYPE);
    expect(mimeTypeForPath("trailing.")).toBe(DEFAULT_MIME_TYPE);
  });
});
