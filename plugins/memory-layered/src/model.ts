/**
 * Pure memory model: four layers, record shapes, validation, dedupe/search
 * normalization and review windows. No storage, clock, filesystem or network
 * access lives here.
 */
import { isValidScope, type MemoryScope } from "./scopes.ts";
import { redactSecrets } from "./redact.ts";

export type MemoryLayer = "L1" | "L2" | "L3" | "L4";

export const MEMORY_LAYERS: readonly MemoryLayer[] = ["L1", "L2", "L3", "L4"];

export interface LayerSpec {
	readonly id: MemoryLayer;
	readonly name: "session-summary" | "core" | "diary" | "knowledge";
	readonly descriptionKey: string;
	readonly maxContentChars: number;
	readonly reviewWindowDays: number;
	readonly defaultImportance: number;
}

export const LAYER_SPECS: Record<MemoryLayer, LayerSpec> = {
	L1: {
		id: "L1",
		name: "session-summary",
		descriptionKey: "layer.L1.description",
		maxContentChars: 2000,
		reviewWindowDays: 1,
		defaultImportance: 0.6,
	},
	L2: {
		id: "L2",
		name: "core",
		descriptionKey: "layer.L2.description",
		maxContentChars: 1000,
		reviewWindowDays: 30,
		defaultImportance: 0.8,
	},
	L3: {
		id: "L3",
		name: "diary",
		descriptionKey: "layer.L3.description",
		maxContentChars: 4000,
		reviewWindowDays: 14,
		defaultImportance: 0.5,
	},
	L4: {
		id: "L4",
		name: "knowledge",
		descriptionKey: "layer.L4.description",
		maxContentChars: 16000,
		reviewWindowDays: 45,
		defaultImportance: 0.4,
	},
};

export function isMemoryLayer(value: unknown): value is MemoryLayer {
	return value === "L1" || value === "L2" || value === "L3" || value === "L4";
}

export const MAX_TITLE_CHARS = 160;
export const MAX_SOURCE_CHARS = 200;
export const MAX_SESSION_ID_CHARS = 128;
export const MAX_CORE_KEY_CHARS = 64;
export const MAX_TAGS = 16;
export const MAX_TAG_CHARS = 48;
export const MAX_RECORD_ID_CHARS = 128;
export const MAX_REVIEWER_CHARS = 120;
export const MAX_AUDIT_NOTE_CHARS = 200;
export const DAY_MS = 86_400_000;

export interface PromotedFrom {
	readonly scopeKey: string;
	readonly recordId?: string;
}

export interface MemoryRecord {
	readonly id: string;
	readonly layer: MemoryLayer;
	readonly scope: MemoryScope;
	readonly content: string;
	readonly title?: string;
	readonly tags: readonly string[];
	readonly coreKey?: string;
	readonly sessionId?: string;
	readonly source?: string;
	readonly createdAt: string;
	readonly updatedAt: string;
	readonly occurredAt?: string;
	readonly importance: number;
	readonly promotedFrom?: PromotedFrom;
}

export interface RememberInput {
	readonly layer: MemoryLayer;
	readonly scope: MemoryScope;
	readonly content: string;
	readonly title?: string;
	readonly tags?: readonly string[];
	readonly coreKey?: string;
	readonly sessionId?: string;
	readonly source?: string;
	readonly occurredAt?: string | Date;
	readonly importance?: number;
}

export type RememberRejectionReason =
	| "invalid-layer"
	| "invalid-scope"
	| "persona-scope-reserved"
	| "invalid-content"
	| "empty-content"
	| "content-too-long"
	| "invalid-session-id"
	| "session-id-required"
	| "session-id-not-allowed"
	| "invalid-core-key"
	| "core-key-not-allowed"
	| "invalid-tags"
	| "invalid-title"
	| "invalid-source"
	| "invalid-importance"
	| "invalid-occurred-at"
	| "occurred-at-not-allowed"
	| "store-full";

export type RememberResult =
	| { readonly ok: true; readonly status: "added" | "updated" | "duplicate"; readonly record: MemoryRecord }
	| { readonly ok: false; readonly reason: RememberRejectionReason };

export interface NormalizedRemember {
	readonly layer: MemoryLayer;
	readonly scope: MemoryScope;
	readonly content: string;
	readonly title?: string;
	readonly tags: readonly string[];
	readonly coreKey?: string;
	readonly sessionId?: string;
	readonly source?: string;
	readonly occurredAt?: string;
	readonly importance: number;
}

export interface NormalizeOptions {
	/** Import validation checks persona records structurally before skipping them. */
	readonly allowPersonaScope?: boolean;
}

export type NormalizeRememberResult =
	| { readonly ok: true; readonly value: NormalizedRemember }
	| { readonly ok: false; readonly reason: RememberRejectionReason };

export interface PromotionAudit {
	readonly id: string;
	readonly at: string;
	readonly fromScope: MemoryScope;
	readonly toScope: MemoryScope;
	readonly fact: string;
	readonly reviewer: string;
	readonly note?: string;
	readonly recordId: string;
	readonly sourceRecordId?: string;
	readonly deduplicated: boolean;
}

export interface MemoryExportPayload {
	readonly format: "zeta-memory-layered";
	readonly version: 1;
	readonly exportedAt: string;
	readonly records: readonly MemoryRecord[];
	readonly promotions?: readonly PromotionAudit[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeText(raw: string): string {
	return raw.replace(/\r\n?/g, "\n").trim();
}

export function hasForbiddenControlChars(text: string): boolean {
	return /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(text);
}

export function normalizeContent(
	raw: unknown,
	layer: MemoryLayer,
): { readonly ok: true; readonly content: string } | { readonly ok: false; readonly reason: "invalid-content" | "empty-content" | "content-too-long" } {
	if (typeof raw !== "string") return { ok: false, reason: "invalid-content" };
	const text = normalizeText(raw);
	if (text.length === 0) return { ok: false, reason: "empty-content" };
	if (text.length > LAYER_SPECS[layer].maxContentChars) return { ok: false, reason: "content-too-long" };
	if (hasForbiddenControlChars(text)) return { ok: false, reason: "invalid-content" };
	const redacted = redactSecrets(text);
	if (redacted.length === 0) return { ok: false, reason: "empty-content" };
	return { ok: true, content: redacted };
}

export function normalizeTitle(raw: unknown): { readonly ok: true; readonly title?: string } | { readonly ok: false; readonly reason: "invalid-title" } {
	if (raw === undefined) return { ok: true };
	if (typeof raw !== "string") return { ok: false, reason: "invalid-title" };
	const text = normalizeText(raw);
	if (text.length === 0) return { ok: true };
	if (text.length > MAX_TITLE_CHARS || hasForbiddenControlChars(text)) return { ok: false, reason: "invalid-title" };
	return { ok: true, title: redactSecrets(text) };
}

export function normalizeSource(raw: unknown): { readonly ok: true; readonly source?: string } | { readonly ok: false; readonly reason: "invalid-source" } {
	if (raw === undefined) return { ok: true };
	if (typeof raw !== "string") return { ok: false, reason: "invalid-source" };
	const text = normalizeText(raw);
	if (text.length === 0) return { ok: true };
	if (text.length > MAX_SOURCE_CHARS || hasForbiddenControlChars(text)) return { ok: false, reason: "invalid-source" };
	return { ok: true, source: redactSecrets(text) };
}

export function normalizeCoreKey(raw: unknown): { readonly ok: true; readonly coreKey?: string } | { readonly ok: false; readonly reason: "invalid-core-key" } {
	if (raw === undefined) return { ok: true };
	if (typeof raw !== "string") return { ok: false, reason: "invalid-core-key" };
	const trimmed = raw.trim();
	if (
		trimmed.length === 0 ||
		trimmed.length > MAX_CORE_KEY_CHARS ||
		/\s/.test(trimmed) ||
		hasForbiddenControlChars(trimmed)
	) {
		return { ok: false, reason: "invalid-core-key" };
	}
	return { ok: true, coreKey: trimmed };
}

export function normalizeTags(raw: unknown): { readonly ok: true; readonly tags: readonly string[] } | { readonly ok: false; readonly reason: "invalid-tags" } {
	if (raw === undefined) return { ok: true, tags: [] };
	if (!Array.isArray(raw) || raw.length > MAX_TAGS) return { ok: false, reason: "invalid-tags" };
	const tags: string[] = [];
	const seen = new Set<string>();
	for (const entry of raw) {
		if (typeof entry !== "string") return { ok: false, reason: "invalid-tags" };
		const text = normalizeText(entry);
		if (text.length === 0) continue;
		if (text.length > MAX_TAG_CHARS || hasForbiddenControlChars(text)) return { ok: false, reason: "invalid-tags" };
		const redacted = redactSecrets(text);
		const identity = redacted.normalize("NFKC").toLowerCase();
		if (seen.has(identity)) continue;
		seen.add(identity);
		tags.push(redacted);
		if (tags.length > MAX_TAGS) return { ok: false, reason: "invalid-tags" };
	}
	return { ok: true, tags };
}

export function normalizeImportance(
	raw: unknown,
	layer: MemoryLayer,
): { readonly ok: true; readonly importance: number } | { readonly ok: false; readonly reason: "invalid-importance" } {
	if (raw === undefined) return { ok: true, importance: LAYER_SPECS[layer].defaultImportance };
	if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > 1) {
		return { ok: false, reason: "invalid-importance" };
	}
	return { ok: true, importance: raw };
}

export function normalizeOccurredAt(
	raw: unknown,
	layer: MemoryLayer,
): { readonly ok: true; readonly occurredAt?: string } | { readonly ok: false; readonly reason: "invalid-occurred-at" | "occurred-at-not-allowed" } {
	if (layer !== "L3") {
		return raw === undefined ? { ok: true } : { ok: false, reason: "occurred-at-not-allowed" };
	}
	if (raw === undefined) return { ok: true };
	const date = raw instanceof Date ? raw : typeof raw === "string" ? new Date(raw) : undefined;
	if (!date || !Number.isFinite(date.getTime())) return { ok: false, reason: "invalid-occurred-at" };
	return { ok: true, occurredAt: date.toISOString() };
}

export function normalizeTimestamp(raw: unknown): string | undefined {
	if (typeof raw !== "string" || raw.trim().length === 0) return undefined;
	const ms = Date.parse(raw);
	if (!Number.isFinite(ms)) return undefined;
	return new Date(ms).toISOString();
}

export function normalizeRememberInput(input: RememberInput, options: NormalizeOptions = {}): NormalizeRememberResult {
	if (!isPlainObject(input)) return { ok: false, reason: "invalid-layer" };
	const { layer, scope, content, title, tags, coreKey, sessionId, source, occurredAt, importance } = input;
	if (!isMemoryLayer(layer)) return { ok: false, reason: "invalid-layer" };
	if (!isValidScope(scope)) return { ok: false, reason: "invalid-scope" };
	const clonedScope: MemoryScope = { kind: scope.kind, key: scope.key };
	if (clonedScope.kind === "persona" && options.allowPersonaScope !== true) {
		return { ok: false, reason: "persona-scope-reserved" };
	}
	if (layer === "L1" && (clonedScope.kind === "persona" || clonedScope.kind === "team")) {
		return { ok: false, reason: "invalid-scope" };
	}

	const normalizedContent = normalizeContent(content, layer);
	if (!normalizedContent.ok) return normalizedContent;

	let normalizedSessionId: string | undefined;
	if (layer === "L1") {
		if (typeof sessionId !== "string") return { ok: false, reason: "session-id-required" };
		const trimmed = sessionId.trim();
		if (trimmed.length === 0) return { ok: false, reason: "session-id-required" };
		if (trimmed.length > MAX_SESSION_ID_CHARS || hasForbiddenControlChars(trimmed)) {
			return { ok: false, reason: "invalid-session-id" };
		}
		normalizedSessionId = trimmed;
	} else if (sessionId !== undefined) {
		return { ok: false, reason: "session-id-not-allowed" };
	}

	let normalizedCoreKey: string | undefined;
	if (layer === "L2") {
		const result = normalizeCoreKey(coreKey);
		if (!result.ok) return result;
		normalizedCoreKey = result.coreKey;
	} else if (coreKey !== undefined) {
		return { ok: false, reason: "core-key-not-allowed" };
	}

	const normalizedOccurredAt = normalizeOccurredAt(occurredAt, layer);
	if (!normalizedOccurredAt.ok) return normalizedOccurredAt;

	const normalizedTitle = normalizeTitle(title);
	if (!normalizedTitle.ok) return normalizedTitle;
	const normalizedSource = normalizeSource(source);
	if (!normalizedSource.ok) return normalizedSource;
	const normalizedTags = normalizeTags(tags);
	if (!normalizedTags.ok) return normalizedTags;
	const normalizedImportance = normalizeImportance(importance, layer);
	if (!normalizedImportance.ok) return normalizedImportance;

	return {
		ok: true,
		value: {
			layer,
			scope: clonedScope,
			content: normalizedContent.content,
			tags: normalizedTags.tags,
			importance: normalizedImportance.importance,
			...(normalizedTitle.title !== undefined ? { title: normalizedTitle.title } : {}),
			...(normalizedCoreKey !== undefined ? { coreKey: normalizedCoreKey } : {}),
			...(normalizedSessionId !== undefined ? { sessionId: normalizedSessionId } : {}),
			...(normalizedSource.source !== undefined ? { source: normalizedSource.source } : {}),
			...(normalizedOccurredAt.occurredAt !== undefined ? { occurredAt: normalizedOccurredAt.occurredAt } : {}),
		},
	};
}

/** Case/whitespace/width-folded content identity used for deduplication. */
export function normalizeForDedupe(text: string): string {
	return text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

export function normalizeForSearch(text: string): string {
	return text
		.replace(/[\u200B-\u200D\uFEFF]/g, "")
		.normalize("NFKC")
		.toLowerCase()
		.replace(/\s+/g, " ")
		.trim();
}

export function tokenizeQuery(query: string): string[] {
	const normalized = normalizeForSearch(query);
	if (normalized.length === 0) return [];
	const tokens: string[] = [];
	const seen = new Set<string>();
	for (const token of normalized.split(/[^\p{L}\p{N}]+/u)) {
		if (token.length === 0 || seen.has(token)) continue;
		seen.add(token);
		tokens.push(token);
	}
	return tokens;
}

export function ageDays(iso: string, nowMs: number): number {
	const ms = Date.parse(iso);
	if (!Number.isFinite(ms)) return 0;
	return Math.max(0, (nowMs - ms) / DAY_MS);
}

export interface RecordSearchScore {
	readonly score: number;
	readonly matchedTerms: readonly string[];
}

/**
 * Deterministic lexical ranking: exact phrase match beats partial token hits,
 * metadata (title/coreKey/source/tags) matches score lower than content, token
 * coverage adds a bounded bonus, and importance contributes a small tie factor.
 */
export function scoreRecord(
	record: MemoryRecord,
	query: string,
	tokens: readonly string[],
): RecordSearchScore | undefined {
	const phrase = normalizeForSearch(query);
	if (phrase.length === 0) return undefined;
	const content = normalizeForSearch(record.content);
	const metaParts: string[] = [];
	if (record.title !== undefined) metaParts.push(record.title);
	if (record.coreKey !== undefined) metaParts.push(record.coreKey);
	if (record.source !== undefined) metaParts.push(record.source);
	for (const tag of record.tags) metaParts.push(tag);
	const meta = normalizeForSearch(metaParts.join(" "));

	let score = 0;
	let phraseHit = false;
	if (content.includes(phrase)) {
		score += 8;
		phraseHit = true;
	} else if (meta.length > 0 && meta.includes(phrase)) {
		score += 5;
		phraseHit = true;
	}
	const matchedTerms: string[] = [];
	for (const token of tokens) {
		const lengthBonus = Math.min(token.length, 8) * 0.25;
		if (content.includes(token)) {
			score += 2 + lengthBonus;
			matchedTerms.push(token);
		} else if (meta.length > 0 && meta.includes(token)) {
			score += 1.25 + lengthBonus;
			matchedTerms.push(token);
		}
	}
	if (!phraseHit && matchedTerms.length === 0) return undefined;
	if (tokens.length > 0) score += (matchedTerms.length / tokens.length) * 1.5;
	score += record.importance * 0.5;
	return { score, matchedTerms };
}
