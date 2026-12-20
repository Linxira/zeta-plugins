import { Buffer } from "node:buffer";

export function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

export function utf8ByteLength(value: string): number {
	return Buffer.byteLength(value, "utf8");
}

export const MAX_ENTITY_ID_LENGTH = 64;

const ENTITY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const WINDOWS_RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * A single path-safe identifier used for note and whiteboard ids/filenames:
 * ASCII letters/digits plus `.`, `_`, `-`; no dot-dot, no trailing dot, no
 * Windows reserved device names.
 */
export function isValidEntityId(value: unknown): value is string {
	if (typeof value !== "string") return false;
	if (value.length === 0 || value.length > MAX_ENTITY_ID_LENGTH) return false;
	if (!ENTITY_ID_PATTERN.test(value)) return false;
	if (value.includes("..") || value.endsWith(".")) return false;
	const stem = value.split(".")[0] ?? "";
	return !WINDOWS_RESERVED_NAMES.test(stem);
}

export function isValidTimestamp(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length >= 10 &&
		value.length <= 40 &&
		Number.isFinite(Date.parse(value))
	);
}

/**
 * Reject NUL and ASCII control characters. Content fields may opt into tab,
 * LF and CR because Markdown is line-oriented.
 */
export function hasControlCharacters(
	value: string,
	options: { allowWhitespaceControls?: boolean } = {},
): boolean {
	for (let index = 0; index < value.length; index += 1) {
		const code = value.charCodeAt(index);
		if (code === 0) return true;
		if (code < 0x20) {
			const allowed = options.allowWhitespaceControls === true && (code === 0x09 || code === 0x0a || code === 0x0d);
			if (!allowed) return true;
		}
		if (code === 0x7f) return true;
	}
	return false;
}
