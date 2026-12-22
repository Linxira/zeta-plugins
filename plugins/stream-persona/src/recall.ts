/** Bounded, deterministic persona/memory recall normalization. */
import { cleanInline, isPlainObject, truncate } from "./text.ts";

export const MAX_RECALL_QUERY_LENGTH = 200;
export const MAX_RECALL_ITEMS = 5;
export const MAX_RECALL_ITEM_LENGTH = 240;

export interface RecallSummary {
	available: boolean;
	query: string;
	items: string[];
	reason?: string;
}

export interface MemoryRecallHookResult {
	available?: boolean;
	/** Plain item list (`string | { content } | { text }`). */
	items?: readonly unknown[];
	/** memory-layered hit list (`string | { content } | { record: { content } }`). */
	hits?: readonly unknown[];
	reason?: string;
}

export type MemoryRecallHook = (query: string) => MemoryRecallHookResult | readonly unknown[] | undefined;

export function normalizeRecallQuery(value: unknown): string {
	if (typeof value !== "string") return "";
	return truncate(cleanInline(value), MAX_RECALL_QUERY_LENGTH);
}

export function normalizeRecallItems(items: unknown): string[] {
	if (!Array.isArray(items)) return [];
	const result: string[] = [];
	const seen = new Set<string>();
	for (const item of items) {
		let text = "";
		if (typeof item === "string") {
			text = item;
		} else if (isPlainObject(item)) {
			if (isPlainObject(item.record) && typeof item.record.content === "string") text = item.record.content;
			else if (typeof item.content === "string") text = item.content;
			else if (typeof item.text === "string") text = item.text;
		}
		const cleaned = truncate(cleanInline(text), MAX_RECALL_ITEM_LENGTH);
		if (!cleaned || seen.has(cleaned)) continue;
		seen.add(cleaned);
		result.push(cleaned);
		if (result.length >= MAX_RECALL_ITEMS) break;
	}
	return result;
}

/**
 * Accept the recall payload shapes seen in Host adapters: a bare array, a
 * `{ items }` summary, or a memory-layered `{ hits }` response.
 */
export function recallItemCandidates(result: unknown): readonly unknown[] {
	if (Array.isArray(result)) return result;
	if (!isPlainObject(result)) return [];
	if (Array.isArray(result.items)) return result.items;
	if (Array.isArray(result.hits)) return result.hits;
	return [];
}

function normalizeHookResult(result: unknown): { available: boolean; items: string[]; reason?: string } {
	if (Array.isArray(result)) {
		const items = normalizeRecallItems(result);
		return items.length > 0 ? { available: true, items } : { available: true, items, reason: "no_results" };
	}
	if (isPlainObject(result)) {
		const available = result.available !== false;
		if (!available) {
			const reason =
				typeof result.reason === "string" && cleanInline(result.reason).length > 0
					? truncate(cleanInline(result.reason), 64)
					: "adapter_error";
			return { available: false, items: [], reason };
		}
		const items = normalizeRecallItems(recallItemCandidates(result));
		const reason =
			typeof result.reason === "string" && cleanInline(result.reason).length > 0
				? truncate(cleanInline(result.reason), 64)
				: undefined;
		if (items.length === 0) return { available: true, items, reason: reason ?? "no_results" };
		return reason ? { available: true, items, reason } : { available: true, items };
	}
	return { available: true, items: [], reason: "no_results" };
}

/**
 * Invoke an optional recall hook synchronously, catching hook errors and
 * bounding output. A missing hook degrades to `adapter_not_configured`.
 */
export function recallWithHook(query: unknown, hook?: MemoryRecallHook): RecallSummary {
	const normalizedQuery = normalizeRecallQuery(query);
	if (!normalizedQuery) return { available: false, query: "", items: [], reason: "empty_query" };
	if (typeof hook !== "function") {
		return { available: false, query: normalizedQuery, items: [], reason: "adapter_not_configured" };
	}
	try {
		const normalized = normalizeHookResult(hook(normalizedQuery));
		return { query: normalizedQuery, ...normalized };
	} catch {
		return { available: false, query: normalizedQuery, items: [], reason: "adapter_error" };
	}
}
