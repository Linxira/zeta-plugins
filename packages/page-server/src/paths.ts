import { realpathSync, statSync } from "node:fs";
import path from "node:path";

/** Reasons a relative page path was rejected. */
export type PathRejection =
  | "empty"
  | "invalid"
  | "absolute"
  | "drive"
  | "outside"
  | "missing"
  | "not-file";

export type RelativePathResult =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: PathRejection };

export type StaticPathResult =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: PathRejection };

export interface RelativePathOptions {
  /**
   * Decode `%xx` escapes in every segment. URL routes use `true`; manifest
   * entries and filesystem-shaped paths use `false` so a literal `%` stays
   * literal.
   */
  readonly decode?: boolean;
}

const DRIVE_PREFIX = /^[A-Za-z]:/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const PLUGIN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Plugin ids are route names, never paths. */
export function isValidPluginId(value: unknown): value is string {
  return typeof value === "string" && PLUGIN_ID.test(value);
}

function reject(reason: PathRejection): { readonly ok: false; readonly reason: PathRejection } {
  return { ok: false, reason };
}

/**
 * Validate and canonicalise a relative path.
 *
 * Rejections are intentionally conservative: empty strings, NUL/control
 * characters, backslashes, absolute paths, Windows drive prefixes, empty
 * segments, and `.`/`..` segments (including percent-encoded forms when
 * decoding). A successful result contains forward-slash-separated segments and
 * can never escape the root it is later resolved against.
 */
export function normalizeRelativePath(
  input: string,
  options: RelativePathOptions = {},
): RelativePathResult {
  if (typeof input !== "string" || input.length === 0) return reject("empty");
  if (CONTROL_CHARS.test(input)) return reject("invalid");
  if (input.includes("\\")) return reject("invalid");
  if (input.startsWith("/")) return reject("absolute");
  if (DRIVE_PREFIX.test(input)) return reject("drive");

  const decode = options.decode ?? true;
  const segments = input.split("/");
  const normalized: string[] = [];

  for (const rawSegment of segments) {
    if (rawSegment.length === 0) return reject("invalid");

    let segment = rawSegment;
    if (decode) {
      try {
        segment = decodeURIComponent(rawSegment);
      } catch {
        return reject("invalid");
      }
    }

    if (segment.length === 0 || CONTROL_CHARS.test(segment)) return reject("invalid");
    if (segment.includes("/") || segment.includes("\\")) return reject("invalid");
    if (segment === ".") return reject("invalid");
    if (segment === "..") return reject("outside");
    if (DRIVE_PREFIX.test(segment)) return reject("drive");

    normalized.push(segment);
  }

  return { ok: true, path: normalized.join("/") };
}

export function isSafeRelativePath(input: string, options: RelativePathOptions = {}): boolean {
  return normalizeRelativePath(input, options).ok;
}

/**
 * Resolve a request path to a regular file inside `root`.
 *
 * The lexical check stops traversal, then real paths are compared so a symlink
 * inside the root may not escape it. Directories and special files report
 * `not-file`; callers map that to 404 and never list contents.
 */
export function resolveStaticPath(
  root: string,
  relative: string,
  options: RelativePathOptions = {},
): StaticPathResult {
  if (typeof root !== "string" || root.length === 0) return reject("invalid");

  const normalized = normalizeRelativePath(relative, options);
  if (!normalized.ok) return normalized;

  let rootReal: string;
  try {
    rootReal = realpathSync(path.resolve(root));
  } catch {
    return reject("missing");
  }

  const target = path.resolve(rootReal, normalized.path);
  if (!isInside(rootReal, target)) return reject("outside");

  let targetReal: string;
  try {
    targetReal = realpathSync(target);
  } catch {
    return reject("missing");
  }
  if (!isInside(rootReal, targetReal)) return reject("outside");

  try {
    if (!statSync(targetReal).isFile()) return reject("not-file");
  } catch {
    return reject("missing");
  }

  return { ok: true, path: targetReal };
}

/** True when `candidate` is strictly below `root` on the current platform. */
function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative.length > 0 && !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`);
}
