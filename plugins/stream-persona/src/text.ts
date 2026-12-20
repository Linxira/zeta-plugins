/** Small pure text/type helpers shared by the stream-persona core. */

const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

/** Strip control characters, collapse whitespace, and trim. */
export function cleanInline(value: string): string {
	return value.replace(CONTROL_CHARS, " ").replace(/\s+/g, " ").trim();
}

export function truncate(value: string, max: number): string {
	return value.length <= max ? value : value.slice(0, max);
}

export function errorMessage(error: unknown): string {
	const raw = error instanceof Error ? error.message : String(error);
	const cleaned = cleanInline(raw);
	return cleaned.length > 0 ? truncate(cleaned, 160) : "adapter_error";
}
