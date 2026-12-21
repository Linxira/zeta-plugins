/** Static MIME table for the asset types plugin pages use. */
export const MIME_TYPES: Readonly<Record<string, string>> = Object.freeze({
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  json: "application/json; charset=utf-8",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  svg: "image/svg+xml",
  woff2: "font/woff2",
  wasm: "application/wasm",
  glb: "model/gltf-binary",
  vrm: "model/gltf-binary",
  bin: "application/octet-stream",
});

export const DEFAULT_MIME_TYPE = "application/octet-stream";

/** Resolve by the file name's final extension; unknown extensions fall back. */
export function mimeTypeForPath(filePath: string): string {
  const name = filePath.slice(Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\")) + 1);
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return DEFAULT_MIME_TYPE;
  return MIME_TYPES[name.slice(dot + 1).toLowerCase()] ?? DEFAULT_MIME_TYPE;
}
