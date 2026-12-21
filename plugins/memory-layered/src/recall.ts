/**
 * Pure recall/context packing: deterministic token estimation, duplicate
 * suppression, lexical/importance/recency ranking and a bounded, citable
 * context string. No embeddings, providers or I/O live here.
 */
import {
	LAYER_SPECS,
	ageDays,
	isMemoryLayer,
	normalizeForDedupe,
	scoreRecord,
	tokenizeQuery,
	type MemoryLayer,
	type MemoryRecord,
} from "./model.ts";

export const RECALL_LAYER_ORDER: readonly MemoryLayer[] = ["L1", "L2", "L3", "L4"];
export const DEFAULT_RECALL_MAX_TOKENS = 1200;
export const MAX_RECALL_TOKENS = 4000;
export const DEFAULT_RECALL_LIMIT = 20;
export const MAX_RECALL_LIMIT = 100;

export interface RecallCandidate {
	readonly record: MemoryRecord;
	/** Optional score supplied by the store's lexical search. */
	readonly lexicalScore?: number;
	readonly matchedTerms?: readonly string[];
}

export interface RecallOptions {
	readonly query?: string;
	readonly layers?: readonly MemoryLayer[];
	readonly limit?: number;
	readonly maxTokens?: number;
	readonly now?: Date | string;
}

export interface RecallHit {
	readonly record: MemoryRecord;
	readonly score: number;
	readonly lexicalScore: number;
	readonly matchedTerms: readonly string[];
	readonly tokens: number;
	readonly truncated: boolean;
}

export interface RecallSection {
	readonly layer: MemoryLayer;
	readonly name: string;
	readonly recordIds: readonly string[];
	readonly tokens: number;
	readonly text: string;
}

export interface RecallUsage {
	readonly maxTokens: number;
	readonly usedTokens: number;
	readonly estimatedTokens: number;
	readonly remainingTokens: number;
	readonly candidateCount: number;
	readonly includedCount: number;
	readonly dedupedCount: number;
	readonly truncated: boolean;
}

export interface RecallResult {
	readonly context: string;
	readonly sections: readonly RecallSection[];
	readonly hits: readonly RecallHit[];
	readonly usage: RecallUsage;
}

/**
 * Approximate token cost: ASCII uses four characters per token, every other
 * code point (CJK, emoji, other scripts) costs one token.
 */
export function estimateTokens(text: string): number {
	let ascii = 0;
	let nonAscii = 0;
	for (const char of text) {
		if (char.codePointAt(0)! < 0x80) ascii += 1;
		else nonAscii += 1;
	}
	return Math.ceil(ascii / 4 + nonAscii);
}

function resolveMaxTokens(raw: number | undefined): number {
	if (raw === undefined) return DEFAULT_RECALL_MAX_TOKENS;
	if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 1) {
		throw new Error("maxTokens must be a positive finite number");
	}
	return Math.min(MAX_RECALL_TOKENS, Math.trunc(raw));
}

function resolveLimit(raw: number | undefined): number {
	if (raw === undefined) return DEFAULT_RECALL_LIMIT;
	if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
		throw new Error("limit must be a non-negative finite number");
	}
	return Math.min(MAX_RECALL_LIMIT, Math.trunc(raw));
}

function resolveNow(value: Date | string | undefined): number {
	const raw = value ?? new Date();
	const date = raw instanceof Date ? raw : new Date(raw);
	if (!Number.isFinite(date.getTime())) throw new Error("Invalid recall timestamp");
	return date.getTime();
}

function selectedLayers(raw: readonly MemoryLayer[] | undefined): Set<MemoryLayer> {
	if (raw === undefined) return new Set(RECALL_LAYER_ORDER);
	if (!Array.isArray(raw)) throw new Error("layers must be an array");
	const selected = new Set<MemoryLayer>();
	for (const layer of raw) {
		if (!isMemoryLayer(layer)) throw new Error(`Unknown memory layer: ${String(layer)}`);
		selected.add(layer);
	}
	return selected;
}

function layerIndex(layer: MemoryLayer): number {
	return RECALL_LAYER_ORDER.indexOf(layer);
}

function singleLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function formatLine(record: MemoryRecord): string {
	const title = record.title !== undefined && record.title.trim().length > 0
		? ` ${record.title.trim()}:`
		: "";
	return `- [${record.id}]${title} ${singleLine(record.content)}`;
}

interface ScoredCandidate {
	readonly candidate: RecallCandidate;
	readonly score: number;
	readonly lexicalScore: number;
	readonly matchedTerms: readonly string[];
}

function rankCandidates(
	candidates: readonly RecallCandidate[],
	query: string,
	nowMs: number,
	selected: Set<MemoryLayer>,
): ScoredCandidate[] {
	const trimmedQuery = query.trim();
	const tokens = trimmedQuery.length > 0 ? tokenizeQuery(query) : [];
	const scored: ScoredCandidate[] = [];
	for (const candidate of candidates) {
		const record = candidate.record;
		if (!selected.has(record.layer)) continue;
		const lexicalResult =
			trimmedQuery.length > 0 ? scoreRecord(record, query, tokens) : undefined;
		const lexicalScore = candidate.lexicalScore ?? lexicalResult?.score ?? 0;
		const matchedTerms = candidate.matchedTerms ?? lexicalResult?.matchedTerms ?? [];
		const age = ageDays(record.updatedAt, nowMs);
		const recency = 1 / (1 + age / 30);
		scored.push({
			candidate,
			score: lexicalScore + record.importance * 2 + recency * 1.5,
			lexicalScore,
			matchedTerms,
		});
	}
	scored.sort(
		(a, b) =>
			b.score - a.score ||
			layerIndex(a.candidate.record.layer) - layerIndex(b.candidate.record.layer) ||
			b.candidate.record.createdAt.localeCompare(a.candidate.record.createdAt) ||
			a.candidate.record.id.localeCompare(b.candidate.record.id),
	);
	return scored;
}

/**
 * Pack ranked candidates into an ordered, citation-bearing context string.
 *
 * Layers are emitted L1 → L2 → L3 → L4. Selection is by the combined lexical +
 * importance + recency score, normalized-content duplicates keep the highest
 * ranked record, and each record line carries `[mem_id]`. Lines that cannot fit
 * the token budget are clipped with an ellipsis or skipped; included content is
 * guaranteed to stay at or below `maxTokens`.
 */
export function packRecall(
	candidates: readonly RecallCandidate[],
	options: RecallOptions = {},
): RecallResult {
	if (!Array.isArray(candidates)) throw new Error("candidates must be an array");
	const query = options.query ?? "";
	if (typeof query !== "string") throw new Error("query must be a string");
	const maxTokens = resolveMaxTokens(options.maxTokens);
	const limit = resolveLimit(options.limit);
	const selected = selectedLayers(options.layers);
	const nowMs = resolveNow(options.now);

	const ranked = rankCandidates(candidates, query, nowMs, selected);
	const seen = new Set<string>();
	const deduped: ScoredCandidate[] = [];
	for (const scored of ranked) {
		const identity = normalizeForDedupe(scored.candidate.record.content) || scored.candidate.record.id;
		if (seen.has(identity)) continue;
		seen.add(identity);
		deduped.push(scored);
	}
	const limited = deduped.slice(0, limit);
	const grouped = new Map<MemoryLayer, ScoredCandidate[]>();
	for (const scored of limited) {
		const layer = scored.candidate.record.layer;
		const list = grouped.get(layer);
		if (list === undefined) grouped.set(layer, [scored]);
		else list.push(scored);
	}

	let context = "";
	const sections: RecallSection[] = [];
	const hits: RecallHit[] = [];
	let truncated = deduped.length > limited.length;
	for (const layer of RECALL_LAYER_ORDER) {
		const layerCandidates = grouped.get(layer);
		if (layerCandidates === undefined || layerCandidates.length === 0) continue;
		const header = `## ${layer} ${LAYER_SPECS[layer].name}`;
		const sectionLines: string[] = [];
		const sectionIds: string[] = [];
		const sectionHits: RecallHit[] = [];
		const buildContext = (line: string): string => {
			const sectionText =
				sectionLines.length === 0
					? `${header}\n${line}`
					: `${sectionLines.join("\n")}\n${line}`;
			return context.length === 0 ? sectionText : `${context}\n\n${sectionText}`;
		};
		for (const scored of layerCandidates) {
			const record = scored.candidate.record;
			const fullLine = formatLine(record);
			let line: string | undefined;
			let clipped = false;
			if (estimateTokens(buildContext(fullLine)) <= maxTokens) {
				line = fullLine;
			} else {
				const prefix = fullLine.slice(0, fullLine.length - singleLine(record.content).length);
				const characters = Array.from(singleLine(record.content));
				let low = 0;
				let high = characters.length - 1;
				while (low <= high) {
					const middle = Math.floor((low + high) / 2);
					const candidateLine = `${prefix}${characters.slice(0, middle).join("").trimEnd()}…`;
					if (estimateTokens(buildContext(candidateLine)) <= maxTokens) {
						line = candidateLine;
						low = middle + 1;
					} else {
						high = middle - 1;
					}
				}
				clipped = line !== undefined;
			}
			if (line === undefined) {
				truncated = true;
				continue;
			}
			if (clipped) truncated = true;
			sectionLines.push(line);
			sectionIds.push(record.id);
			sectionHits.push({
				record,
				score: scored.score,
				lexicalScore: scored.lexicalScore,
				matchedTerms: scored.matchedTerms,
				tokens: estimateTokens(line),
				truncated: clipped,
			});
		}
		if (sectionLines.length === 0) continue;
		const sectionText = `${header}\n${sectionLines.join("\n")}`;
		context = context.length === 0 ? sectionText : `${context}\n\n${sectionText}`;
		sections.push({
			layer,
			name: LAYER_SPECS[layer].name,
			recordIds: sectionIds,
			tokens: estimateTokens(sectionText),
			text: sectionText,
		});
		hits.push(...sectionHits);
	}

	const usedTokens = estimateTokens(context);
	return {
		context,
		sections,
		hits,
		usage: {
			maxTokens,
			usedTokens,
			estimatedTokens: usedTokens,
			remainingTokens: Math.max(0, maxTokens - usedTokens),
			candidateCount: candidates.length,
			includedCount: hits.length,
			dedupedCount: ranked.length - deduped.length,
			truncated,
		},
	};
}
