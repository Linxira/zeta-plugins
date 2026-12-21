/**
 * In-memory layered memory store (the plugin's default) plus optional callback
 * persistence adapter. Nothing here imports filesystem or network modules.
 *
 * Ordinary reads/writes always use an explicit validated scope read set and a
 * single write scope. The persona scope is written only by {@link promote},
 * which requires an explicit review decision, a reviewer identity, and a
 * distilled single-line fact.
 */
import {
	LAYER_SPECS,
	MEMORY_LAYERS,
	MAX_AUDIT_NOTE_CHARS,
	MAX_REVIEWER_CHARS,
	ageDays,
	isMemoryLayer,
	normalizeCoreKey,
	normalizeForDedupe,
	normalizeForSearch,
	normalizeRememberInput,
	normalizeTags,
	normalizeText,
	scoreRecord,
	tokenizeQuery,
	type MemoryExportPayload,
	type MemoryLayer,
	type MemoryRecord,
	type PromotionAudit,
	type RememberInput,
	type RememberResult,
} from "./model.ts";
import { validatePromotableFact } from "./redact.ts";
import {
	assertSafeReadSet,
	assertValidScope,
	isValidScope,
	scopeEquals,
	scopeId,
	type Audience,
	type MemoryScope,
} from "./scopes.ts";
import {
	DEFAULT_MAX_EXPORT_RECORDS,
	MemoryTransferError,
	validateImportPayload,
	type ImportOptions,
	type ImportedRecord,
} from "./transfer.ts";

const MAX_SEARCH_LIMIT = 100;
const MAX_REVIEW_LIMIT = 200;
const MAX_AUDIT_RECORDS = 1000;
const DEFAULT_STORE_MAX_RECORDS = 5000;

export interface MemoryPersistenceAdapter {
	load(): string | null | undefined | Promise<string | null | undefined>;
	save(serialized: string): void | Promise<void>;
}

export interface MemoryStoreOptions {
	readonly now?: () => Date;
	readonly maxRecords?: number;
	readonly adapter?: MemoryPersistenceAdapter;
}

export interface AccessOptions {
	/** Ordered, validated read set (e.g. [persona, conversation]). */
	readonly scopes: readonly MemoryScope[];
	readonly audience: Audience;
	readonly sessionId?: string;
}

export interface StatusOptions extends AccessOptions {
	readonly now?: Date | string;
}

export interface StoreStatus {
	readonly total: number;
	readonly byLayer: Readonly<Record<MemoryLayer, number>>;
	readonly byScope: ReadonlyArray<{ readonly scope: MemoryScope; readonly count: number }>;
	readonly dueForReview: number;
}

export interface DeleteCoreInput {
	readonly scope: MemoryScope;
	readonly coreKey: string;
}

export interface DeleteCoreResult {
	readonly deleted: boolean;
	readonly record?: MemoryRecord;
}

export interface SearchOptions extends AccessOptions {
	readonly query: string;
	readonly layers?: readonly MemoryLayer[];
	readonly limit?: number;
}

export interface MemorySearchHit {
	readonly record: MemoryRecord;
	readonly score: number;
	readonly matchedTerms: readonly string[];
}

export interface ReviewOptions extends AccessOptions {
	/** Current conversation write scope; only L2 records here are promotable. */
	readonly writeScope?: MemoryScope;
	readonly layers?: readonly MemoryLayer[];
	readonly now?: Date | string;
	readonly dueOnly?: boolean;
	readonly promotableOnly?: boolean;
	readonly limit?: number;
}

export interface ReviewItem {
	readonly record: MemoryRecord;
	readonly ageDays: number;
	readonly dueForReview: boolean;
	readonly promotable: boolean;
}

export interface PromoteInput {
	readonly fromScope: MemoryScope;
	readonly toScope: MemoryScope;
	readonly recordId?: string;
	readonly fact?: string;
	readonly reviewed: boolean;
	readonly reviewer: string;
	readonly note?: string;
	readonly coreKey?: string;
	readonly tags?: readonly string[];
}

export type PromotionRejectionReason =
	| "review-required"
	| "reviewer-required"
	| "invalid-reviewer"
	| "invalid-target-scope"
	| "invalid-source-scope"
	| "invalid-record-id"
	| "record-not-found"
	| "source-scope-mismatch"
	| "record-not-promotable"
	| "fact-required"
	| "empty"
	| "too-long"
	| "conversation-only-details"
	| "secret"
	| "invalid-core-key"
	| "invalid-tags"
	| "invalid-note"
	| "store-full";

export type PromoteResult =
	| {
			readonly ok: true;
			readonly record: MemoryRecord;
			readonly audit: PromotionAudit;
			readonly deduplicated: boolean;
			readonly updated: boolean;
	  }
	| { readonly ok: false; readonly reason: PromotionRejectionReason };

export interface PruneOptions {
	readonly now?: Date | string;
	/** Per-layer age limits in days; default is each layer's review window. `null` disables expiry. */
	readonly maxAgeDays?: Partial<Record<MemoryLayer, number | null>>;
	readonly maxRecordsPerLayer?: Partial<Record<MemoryLayer, number>>;
	readonly maxTotal?: number;
	/** Persona records are protected unless this is explicitly true. */
	readonly includePersona?: boolean;
}

export interface PruneResult {
	readonly removed: number;
	readonly removedIds: readonly string[];
	readonly remaining: number;
}

export interface ExportOptions {
	readonly scopes?: readonly MemoryScope[];
	readonly layers?: readonly MemoryLayer[];
	readonly includeAudits?: boolean;
	readonly maxRecords?: number;
	readonly now?: Date | string;
}

export interface ImportSummary {
	readonly imported: number;
	readonly skippedDuplicates: number;
	readonly skippedPersona: number;
	readonly warnings: readonly string[];
}

function validateLayersOption(layers: readonly MemoryLayer[] | undefined): Set<MemoryLayer> | undefined {
	if (layers === undefined) return undefined;
	if (!Array.isArray(layers)) throw new Error("layers must be an array");
	const selected = new Set<MemoryLayer>();
	for (const layer of layers) {
		if (!isMemoryLayer(layer)) throw new Error(`Unknown memory layer: ${String(layer)}`);
		selected.add(layer);
	}
	return selected;
}

function cloneRecord(record: MemoryRecord): MemoryRecord {
	return {
		id: record.id,
		layer: record.layer,
		scope: { kind: record.scope.kind, key: record.scope.key },
		content: record.content,
		...(record.title !== undefined ? { title: record.title } : {}),
		tags: [...record.tags],
		...(record.coreKey !== undefined ? { coreKey: record.coreKey } : {}),
		...(record.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
		...(record.source !== undefined ? { source: record.source } : {}),
		createdAt: record.createdAt,
		updatedAt: record.updatedAt,
		...(record.occurredAt !== undefined ? { occurredAt: record.occurredAt } : {}),
		importance: record.importance,
		...(record.promotedFrom !== undefined
			? {
					promotedFrom: {
						scopeKey: record.promotedFrom.scopeKey,
						...(record.promotedFrom.recordId !== undefined ? { recordId: record.promotedFrom.recordId } : {}),
					},
				}
			: {}),
	};
}

function cloneAudit(audit: PromotionAudit): PromotionAudit {
	return {
		id: audit.id,
		at: audit.at,
		fromScope: { kind: audit.fromScope.kind, key: audit.fromScope.key },
		toScope: { kind: audit.toScope.kind, key: audit.toScope.key },
		fact: audit.fact,
		reviewer: audit.reviewer,
		...(audit.note !== undefined ? { note: audit.note } : {}),
		recordId: audit.recordId,
		...(audit.sourceRecordId !== undefined ? { sourceRecordId: audit.sourceRecordId } : {}),
		deduplicated: audit.deduplicated,
	};
}

export class LayeredMemoryStore {
	readonly maxRecords: number;
	private readonly now: () => Date;
	private readonly adapter?: MemoryPersistenceAdapter;
	private readonly records = new Map<string, MemoryRecord>();
	private readonly contentIndex = new Map<string, string>();
	private readonly coreIndex = new Map<string, string>();
	private readonly audits: PromotionAudit[] = [];
	private sequence = 0;
	private auditSequence = 0;

	constructor(options: MemoryStoreOptions = {}) {
		if (options.maxRecords !== undefined) {
			if (!Number.isFinite(options.maxRecords) || options.maxRecords < 1) {
				throw new Error("maxRecords must be a positive finite number");
			}
			this.maxRecords = Math.trunc(options.maxRecords);
		} else {
			this.maxRecords = DEFAULT_STORE_MAX_RECORDS;
		}
		this.now = options.now ?? (() => new Date());
		this.adapter = options.adapter;
	}

	get size(): number {
		return this.records.size;
	}

	/** The configured callback adapter, if any; never a filesystem or network handle. */
	get persistenceAdapter(): MemoryPersistenceAdapter | undefined {
		return this.adapter;
	}

	private resolveNow(value?: Date | string): Date {
		const raw = value ?? this.now();
		const date = raw instanceof Date ? raw : new Date(raw);
		if (!Number.isFinite(date.getTime())) throw new Error("Invalid timestamp");
		return date;
	}

	private contentKey(scope: MemoryScope, layer: MemoryLayer, content: string, sessionId?: string): string {
		if (layer === "L1") return `L1\u0001${scopeId(scope)}\u0001${sessionId ?? ""}`;
		return `${layer}\u0001${scopeId(scope)}\u0001${normalizeForDedupe(content)}`;
	}

	private coreKey(scope: MemoryScope, coreKey: string): string {
		return `${scopeId(scope)}\u0001${coreKey.normalize("NFKC").toLowerCase()}`;
	}

	private nextId(): string {
		let id: string;
		do {
			this.sequence += 1;
			id = `mem_${this.sequence}`;
		} while (this.records.has(id));
		return id;
	}

	private removeIndexes(record: MemoryRecord): void {
		const contentKey = this.contentKey(record.scope, record.layer, record.content, record.sessionId);
		if (this.contentIndex.get(contentKey) === record.id) this.contentIndex.delete(contentKey);
		if (record.layer === "L2" && record.coreKey !== undefined) {
			const coreKey = this.coreKey(record.scope, record.coreKey);
			if (this.coreIndex.get(coreKey) === record.id) this.coreIndex.delete(coreKey);
		}
	}

	private addIndexes(record: MemoryRecord): void {
		this.contentIndex.set(this.contentKey(record.scope, record.layer, record.content, record.sessionId), record.id);
		if (record.layer === "L2" && record.coreKey !== undefined) {
			this.coreIndex.set(this.coreKey(record.scope, record.coreKey), record.id);
		}
	}

	private putRecord(record: MemoryRecord): void {
		const previous = this.records.get(record.id);
		if (previous !== undefined) this.removeIndexes(previous);
		this.records.set(record.id, record);
		this.addIndexes(record);
	}

	private deleteRecord(id: string): boolean {
		const previous = this.records.get(id);
		if (previous === undefined) return false;
		this.removeIndexes(previous);
		this.records.delete(id);
		return true;
	}

	private visibleRecords(options: AccessOptions): MemoryRecord[] {
		const scopes = assertSafeReadSet(options.audience, options.scopes);
		const wanted = new Set(scopes.map(scope => scopeId(scope)));
		let sessionId: string | undefined;
		if (options.sessionId !== undefined) {
			if (typeof options.sessionId !== "string" || options.sessionId.trim().length === 0) {
				throw new Error("sessionId must be a non-empty string");
			}
			sessionId = options.sessionId.trim();
		}
		const visible: MemoryRecord[] = [];
		for (const record of this.records.values()) {
			if (!wanted.has(scopeId(record.scope))) continue;
			if (record.layer === "L1" && record.sessionId !== sessionId) continue;
			visible.push(record);
		}
		return visible;
	}

	remember(input: RememberInput): RememberResult {
		const normalized = normalizeRememberInput(input);
		if (!normalized.ok) return normalized;
		const value = normalized.value;
		const nowIso = this.resolveNow().toISOString();

		if (value.layer === "L1") {
			const key = this.contentKey(value.scope, "L1", value.content, value.sessionId);
			const existingId = this.contentIndex.get(key);
			if (existingId !== undefined) {
				const existing = this.records.get(existingId);
				if (existing !== undefined) {
					const same =
						normalizeForDedupe(existing.content) === normalizeForDedupe(value.content) &&
						existing.title === value.title &&
						existing.source === value.source &&
						existing.importance === value.importance &&
						existing.tags.length === value.tags.length &&
						existing.tags.every((tag, index) => tag === value.tags[index]);
					if (same) return { ok: true, status: "duplicate", record: existing };
					const updated: MemoryRecord = {
						id: existing.id,
						layer: "L1",
						scope: existing.scope,
						content: value.content,
						...(value.title !== undefined ? { title: value.title } : {}),
						tags: [...value.tags],
						...(value.sessionId !== undefined ? { sessionId: value.sessionId } : {}),
						...(value.source !== undefined ? { source: value.source } : {}),
						createdAt: existing.createdAt,
						updatedAt: nowIso,
						importance: value.importance,
					};
					this.putRecord(updated);
					return { ok: true, status: "updated", record: updated };
				}
			}
		}

		if (value.layer === "L2" && value.coreKey !== undefined) {
			const coreKeyId = this.coreIndex.get(this.coreKey(value.scope, value.coreKey));
			if (coreKeyId !== undefined) {
				const existing = this.records.get(coreKeyId);
				if (existing !== undefined) {
					if (normalizeForDedupe(existing.content) === normalizeForDedupe(value.content)) {
						return { ok: true, status: "duplicate", record: existing };
					}
					const ownerId = this.contentIndex.get(this.contentKey(value.scope, "L2", value.content));
					if (ownerId !== undefined && ownerId !== coreKeyId) {
						const owner = this.records.get(ownerId);
						if (owner !== undefined) return { ok: true, status: "duplicate", record: owner };
					}
					const updated: MemoryRecord = {
						id: existing.id,
						layer: "L2",
						scope: existing.scope,
						content: value.content,
						...(value.title !== undefined ? { title: value.title } : {}),
						tags: [...value.tags],
						coreKey: existing.coreKey ?? value.coreKey,
						...(value.source !== undefined ? { source: value.source } : {}),
						createdAt: existing.createdAt,
						updatedAt: nowIso,
						importance: value.importance,
						...(existing.promotedFrom !== undefined ? { promotedFrom: existing.promotedFrom } : {}),
					};
					this.putRecord(updated);
					return { ok: true, status: "updated", record: updated };
				}
			}
		}

		const dedupeKey = this.contentKey(value.scope, value.layer, value.content, value.sessionId);
		const duplicateId = this.contentIndex.get(dedupeKey);
		if (duplicateId !== undefined) {
			const existing = this.records.get(duplicateId);
			if (existing !== undefined) return { ok: true, status: "duplicate", record: existing };
		}
		if (this.records.size >= this.maxRecords) return { ok: false, reason: "store-full" };

		const record: MemoryRecord = {
			id: this.nextId(),
			layer: value.layer,
			scope: value.scope,
			content: value.content,
			...(value.title !== undefined ? { title: value.title } : {}),
			tags: [...value.tags],
			...(value.coreKey !== undefined ? { coreKey: value.coreKey } : {}),
			...(value.sessionId !== undefined ? { sessionId: value.sessionId } : {}),
			...(value.source !== undefined ? { source: value.source } : {}),
			createdAt: nowIso,
			updatedAt: nowIso,
			...(value.occurredAt !== undefined ? { occurredAt: value.occurredAt } : value.layer === "L3" ? { occurredAt: nowIso } : {}),
			importance: value.importance,
		};
		this.putRecord(record);
		return { ok: true, status: "added", record };
	}

	/** Replace or create the single L1 summary for one session and scope. */
	setSessionSummary(input: {
		readonly scope: MemoryScope;
		readonly sessionId: string;
		readonly content: string;
		readonly title?: string;
		readonly tags?: readonly string[];
		readonly importance?: number;
	}): RememberResult {
		return this.remember({
			layer: "L1",
			scope: input.scope,
			sessionId: input.sessionId,
			content: input.content,
			...(input.title !== undefined ? { title: input.title } : {}),
			...(input.tags !== undefined ? { tags: input.tags } : {}),
			...(input.importance !== undefined ? { importance: input.importance } : {}),
		});
	}

	/**
	 * Delete one L2 core record by scope and core key. The persona scope is
	 * reserved for explicit reviewed promotion, so it can never be deleted here.
	 * Invalid scopes/keys and missing records are a no-op rather than an error.
	 */
	deleteCore(input: DeleteCoreInput): DeleteCoreResult {
		if (!isValidScope(input?.scope) || input.scope.kind === "persona") return { deleted: false };
		const normalized = normalizeCoreKey(input.coreKey);
		if (!normalized.ok || normalized.coreKey === undefined) return { deleted: false };
		const id = this.coreIndex.get(this.coreKey(input.scope, normalized.coreKey));
		if (id === undefined) return { deleted: false };
		const record = this.records.get(id);
		if (record === undefined) return { deleted: false };
		const deletedRecord = cloneRecord(record);
		this.deleteRecord(id);
		return { deleted: true, record: deletedRecord };
	}

	list(options: AccessOptions & { readonly layers?: readonly MemoryLayer[] }): MemoryRecord[] {
		const layers = validateLayersOption(options.layers);
		const visible = this.visibleRecords(options);
		const selected = layers === undefined ? visible : visible.filter(record => layers.has(record.layer));
		selected.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
		return selected;
	}

	status(options: StatusOptions): StoreStatus {
		const visible = this.visibleRecords(options);
		const nowMs = this.resolveNow(options.now).getTime();
		const byLayer: Record<MemoryLayer, number> = { L1: 0, L2: 0, L3: 0, L4: 0 };
		const byScope = new Map<string, { scope: MemoryScope; count: number }>();
		let dueForReview = 0;
		for (const record of visible) {
			byLayer[record.layer] += 1;
			const id = scopeId(record.scope);
			const entry = byScope.get(id);
			if (entry === undefined) {
				byScope.set(id, { scope: { kind: record.scope.kind, key: record.scope.key }, count: 1 });
			} else {
				entry.count += 1;
			}
			if (ageDays(record.createdAt, nowMs) >= LAYER_SPECS[record.layer].reviewWindowDays) dueForReview += 1;
		}
		return {
			total: visible.length,
			byLayer,
			byScope: [...byScope.values()].sort(
				(a, b) =>
					b.count - a.count ||
					a.scope.kind.localeCompare(b.scope.kind) ||
					a.scope.key.localeCompare(b.scope.key),
			),
			dueForReview,
		};
	}

	search(options: SearchOptions): MemorySearchHit[] {
		if (typeof options.query !== "string") throw new Error("query must be a string");
		const layers = validateLayersOption(options.layers);
		let limit = 10;
		if (options.limit !== undefined) {
			if (typeof options.limit !== "number" || !Number.isFinite(options.limit) || options.limit < 0) {
				throw new Error("limit must be a non-negative finite number");
			}
			limit = Math.trunc(options.limit);
		}
		if (limit === 0) return [];
		limit = Math.min(limit, MAX_SEARCH_LIMIT);

		const visible = this.visibleRecords(options);
		const candidates = layers === undefined ? visible : visible.filter(record => layers.has(record.layer));
		const normalizedQuery = normalizeForSearch(options.query);
		if (normalizedQuery.length === 0) {
			const recent = [...candidates].sort(
				(a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id),
			);
			return recent.slice(0, limit).map(record => ({ record, score: 0, matchedTerms: [] }));
		}
		const tokens = tokenizeQuery(options.query);
		if (tokens.length === 0) return [];

		const hits: MemorySearchHit[] = [];
		for (const record of candidates) {
			const scored = scoreRecord(record, options.query, tokens);
			if (scored !== undefined) {
				hits.push({ record, score: scored.score, matchedTerms: scored.matchedTerms });
			}
		}
		hits.sort(
			(a, b) =>
				b.score - a.score ||
				b.record.createdAt.localeCompare(a.record.createdAt) ||
				a.record.id.localeCompare(b.record.id),
		);
		return hits.slice(0, limit);
	}

	review(options: ReviewOptions): ReviewItem[] {
		let writeScope: MemoryScope | undefined;
		if (options.writeScope !== undefined) {
			writeScope = assertValidScope(options.writeScope);
		}
		const layers = validateLayersOption(options.layers);
		let limit = 50;
		if (options.limit !== undefined) {
			if (typeof options.limit !== "number" || !Number.isFinite(options.limit) || options.limit < 0) {
				throw new Error("limit must be a non-negative finite number");
			}
			limit = Math.trunc(options.limit);
		}
		if (limit === 0) return [];
		limit = Math.min(limit, MAX_REVIEW_LIMIT);

		const nowMs = this.resolveNow(options.now).getTime();
		const visible = this.visibleRecords(options);
		const items: ReviewItem[] = [];
		for (const record of visible) {
			if (layers !== undefined && !layers.has(record.layer)) continue;
			const age = ageDays(record.createdAt, nowMs);
			const dueForReview = age >= LAYER_SPECS[record.layer].reviewWindowDays;
			const promotable =
				record.layer === "L2" &&
				record.scope.kind !== "persona" &&
				writeScope !== undefined &&
				writeScope.kind !== "persona" &&
				scopeEquals(record.scope, writeScope);
			if (options.dueOnly === true && !dueForReview) continue;
			if (options.promotableOnly === true && !promotable) continue;
			items.push({ record, ageDays: age, dueForReview, promotable });
		}
		items.sort(
			(a, b) =>
				Number(b.dueForReview) - Number(a.dueForReview) ||
				Number(b.promotable) - Number(a.promotable) ||
				b.ageDays - a.ageDays ||
				a.record.id.localeCompare(b.record.id),
		);
		return items.slice(0, limit);
	}

	private appendAudit(input: {
		readonly at: string;
		readonly fromScope: MemoryScope;
		readonly toScope: MemoryScope;
		readonly fact: string;
		readonly reviewer: string;
		readonly note?: string;
		readonly recordId: string;
		readonly sourceRecordId?: string;
		readonly deduplicated: boolean;
	}): PromotionAudit {
		this.auditSequence += 1;
		const audit: PromotionAudit = {
			id: `audit_${this.auditSequence}`,
			at: input.at,
			fromScope: { kind: input.fromScope.kind, key: input.fromScope.key },
			toScope: { kind: input.toScope.kind, key: input.toScope.key },
			fact: input.fact,
			reviewer: input.reviewer,
			...(input.note !== undefined ? { note: input.note } : {}),
			recordId: input.recordId,
			...(input.sourceRecordId !== undefined ? { sourceRecordId: input.sourceRecordId } : {}),
			deduplicated: input.deduplicated,
		};
		this.audits.push(audit);
		if (this.audits.length > MAX_AUDIT_RECORDS) this.audits.splice(0, this.audits.length - MAX_AUDIT_RECORDS);
		return audit;
	}

	/** Explicit, reviewed promotion of one distilled fact into the persona scope. */
	promote(input: PromoteInput): PromoteResult {
		if (!isValidScope(input.toScope) || input.toScope.kind !== "persona") {
			return { ok: false, reason: "invalid-target-scope" };
		}
		if (
			!isValidScope(input.fromScope) ||
			(input.fromScope.kind !== "conversation" && input.fromScope.kind !== "dm")
		) {
			return { ok: false, reason: "invalid-source-scope" };
		}
		if (input.reviewed !== true) return { ok: false, reason: "review-required" };
		const reviewer = typeof input.reviewer === "string" ? input.reviewer.trim() : "";
		if (reviewer.length === 0) return { ok: false, reason: "reviewer-required" };
		if (reviewer.length > MAX_REVIEWER_CHARS || /[\r\n\u0000-\u001f\u007f]/.test(reviewer)) {
			return { ok: false, reason: "invalid-reviewer" };
		}

		let sourceRecordId: string | undefined;
		let sourceRecord: MemoryRecord | undefined;
		if (input.recordId !== undefined) {
			if (typeof input.recordId !== "string") return { ok: false, reason: "invalid-record-id" };
			const trimmed = input.recordId.trim();
			if (trimmed.length === 0 || trimmed.length > 128 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
				return { ok: false, reason: "invalid-record-id" };
			}
			sourceRecordId = trimmed;
			sourceRecord = this.records.get(trimmed);
			if (sourceRecord === undefined) return { ok: false, reason: "record-not-found" };
			if (!scopeEquals(sourceRecord.scope, input.fromScope)) return { ok: false, reason: "source-scope-mismatch" };
			if (sourceRecord.layer !== "L2") return { ok: false, reason: "record-not-promotable" };
		}
		const factCandidate: unknown =
			input.fact !== undefined ? input.fact : sourceRecord !== undefined ? sourceRecord.content : undefined;
		if (factCandidate === undefined) return { ok: false, reason: "fact-required" };
		const validatedFact = validatePromotableFact(factCandidate);
		if (!validatedFact.ok) return { ok: false, reason: validatedFact.reason };
		const fact = validatedFact.fact;

		const normalizedCoreKey = normalizeCoreKey(input.coreKey ?? sourceRecord?.coreKey);
		if (!normalizedCoreKey.ok) return normalizedCoreKey;
		const normalizedTags = normalizeTags(input.tags);
		if (!normalizedTags.ok) return normalizedTags;
		let note: string | undefined;
		if (input.note !== undefined) {
			if (typeof input.note !== "string") return { ok: false, reason: "invalid-note" };
			const trimmed = normalizeText(input.note);
			if (trimmed.length > MAX_AUDIT_NOTE_CHARS || /[\r\n\u0000-\u001f\u007f]/.test(trimmed)) {
				return { ok: false, reason: "invalid-note" };
			}
			if (trimmed.length > 0) note = trimmed;
		}

		const toScope: MemoryScope = { kind: input.toScope.kind, key: input.toScope.key };
		const fromScope: MemoryScope = { kind: input.fromScope.kind, key: input.fromScope.key };
		const nowIso = this.resolveNow().toISOString();
		const existingContentId = this.contentIndex.get(this.contentKey(toScope, "L2", fact));
		if (existingContentId !== undefined) {
			const existing = this.records.get(existingContentId);
			if (existing !== undefined) {
				const audit = this.appendAudit({
					at: nowIso,
					fromScope,
					toScope,
					fact,
					reviewer,
					...(note !== undefined ? { note } : {}),
					recordId: existing.id,
					...(sourceRecordId !== undefined ? { sourceRecordId } : {}),
					deduplicated: true,
				});
				return { ok: true, record: existing, audit, deduplicated: true, updated: false };
			}
		}

		let record: MemoryRecord | undefined;
		let updated = false;
		if (normalizedCoreKey.coreKey !== undefined) {
			const coreKeyId = this.coreIndex.get(this.coreKey(toScope, normalizedCoreKey.coreKey));
			if (coreKeyId !== undefined) {
				const existing = this.records.get(coreKeyId);
				if (existing !== undefined) {
					const finalCoreKey = existing.coreKey ?? normalizedCoreKey.coreKey;
					record = {
						id: existing.id,
						layer: "L2",
						scope: existing.scope,
						content: fact,
						...(existing.title !== undefined ? { title: existing.title } : {}),
						tags: normalizedTags.tags.length > 0 ? [...normalizedTags.tags] : existing.tags,
						...(finalCoreKey !== undefined ? { coreKey: finalCoreKey } : {}),
						source: "memory-promotion",
						createdAt: existing.createdAt,
						updatedAt: nowIso,
						importance: 0.9,
						promotedFrom: {
							scopeKey: fromScope.key,
							...(sourceRecordId !== undefined ? { recordId: sourceRecordId } : {}),
						},
					};
					this.putRecord(record);
					updated = true;
				}
			}
		}
		if (record === undefined) {
			if (this.records.size >= this.maxRecords) return { ok: false, reason: "store-full" };
			record = {
				id: this.nextId(),
				layer: "L2",
				scope: toScope,
				content: fact,
				tags: [...normalizedTags.tags],
				...(normalizedCoreKey.coreKey !== undefined ? { coreKey: normalizedCoreKey.coreKey } : {}),
				source: "memory-promotion",
				createdAt: nowIso,
				updatedAt: nowIso,
				importance: 0.9,
				promotedFrom: {
					scopeKey: fromScope.key,
					...(sourceRecordId !== undefined ? { recordId: sourceRecordId } : {}),
				},
			};
			this.putRecord(record);
		}
		const audit = this.appendAudit({
			at: nowIso,
			fromScope,
			toScope,
			fact,
			reviewer,
			...(note !== undefined ? { note } : {}),
			recordId: record.id,
			...(sourceRecordId !== undefined ? { sourceRecordId } : {}),
			deduplicated: false,
		});
		return { ok: true, record, audit, deduplicated: false, updated };
	}

	promotionAudit(options: { readonly scopes?: readonly MemoryScope[] } = {}): readonly PromotionAudit[] {
		let wanted: Set<string> | undefined;
		if (options.scopes !== undefined) {
			assertSafeReadSet("local", options.scopes);
			wanted = new Set(options.scopes.map(scope => scopeId(scope)));
		}
		const selected = this.audits.filter(
			audit =>
				wanted === undefined ||
				wanted.has(scopeId(audit.fromScope)) ||
				wanted.has(scopeId(audit.toScope)),
		);
		return selected.map(cloneAudit);
	}

	prune(options: PruneOptions = {}): PruneResult {
		const nowMs = this.resolveNow(options.now).getTime();
		const windows: Record<MemoryLayer, number | null> = {
			L1: LAYER_SPECS.L1.reviewWindowDays,
			L2: LAYER_SPECS.L2.reviewWindowDays,
			L3: LAYER_SPECS.L3.reviewWindowDays,
			L4: LAYER_SPECS.L4.reviewWindowDays,
		};
		if (options.maxAgeDays !== undefined) {
			for (const layer of MEMORY_LAYERS) {
				const configured = options.maxAgeDays[layer];
				if (configured === undefined) continue;
				if (configured !== null && (typeof configured !== "number" || !Number.isFinite(configured) || configured < 0)) {
					throw new Error("maxAgeDays values must be non-negative numbers or null");
				}
				windows[layer] = configured;
			}
		}
		const includePersona = options.includePersona === true;
		const removable = (record: MemoryRecord): boolean => includePersona || record.scope.kind !== "persona";
		const toRemove = new Set<string>();
		for (const record of this.records.values()) {
			if (!removable(record)) continue;
			const window = windows[record.layer];
			if (window === null) continue;
			if (ageDays(record.createdAt, nowMs) > window) toRemove.add(record.id);
		}
		if (options.maxRecordsPerLayer !== undefined) {
			for (const layer of MEMORY_LAYERS) {
				const cap = options.maxRecordsPerLayer[layer];
				if (cap === undefined) continue;
				if (typeof cap !== "number" || !Number.isFinite(cap) || cap < 0) {
					throw new Error("maxRecordsPerLayer values must be non-negative numbers");
				}
				const remainingLayer = [...this.records.values()]
					.filter(record => record.layer === layer && !toRemove.has(record.id))
					.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
				let excess = remainingLayer.length - Math.trunc(cap);
				for (const record of remainingLayer) {
					if (excess <= 0) break;
					if (!removable(record)) continue;
					toRemove.add(record.id);
					excess -= 1;
				}
			}
		}
		if (options.maxTotal !== undefined) {
			if (typeof options.maxTotal !== "number" || !Number.isFinite(options.maxTotal) || options.maxTotal < 0) {
				throw new Error("maxTotal must be a non-negative number");
			}
			const remaining = [...this.records.values()]
				.filter(record => !toRemove.has(record.id))
				.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
			let excess = remaining.length - Math.trunc(options.maxTotal);
			for (const record of remaining) {
				if (excess <= 0) break;
				if (!removable(record)) continue;
				toRemove.add(record.id);
				excess -= 1;
			}
		}
		for (const id of toRemove) this.deleteRecord(id);
		return { removed: toRemove.size, removedIds: [...toRemove].sort(), remaining: this.records.size };
	}

	exportData(options: ExportOptions = {}): MemoryExportPayload {
		let wantedScopes: Set<string> | undefined;
		if (options.scopes !== undefined) {
			assertSafeReadSet("local", options.scopes);
			wantedScopes = new Set(options.scopes.map(scope => scopeId(scope)));
		}
		const wantedLayers = validateLayersOption(options.layers);
		let maxRecords = DEFAULT_MAX_EXPORT_RECORDS;
		if (options.maxRecords !== undefined) {
			if (typeof options.maxRecords !== "number" || !Number.isFinite(options.maxRecords) || options.maxRecords < 0) {
				throw new MemoryTransferError("invalid-options", "maxRecords must be a non-negative finite number");
			}
			maxRecords = Math.trunc(options.maxRecords);
		}
		const selected = [...this.records.values()]
			.filter(record => wantedScopes === undefined || wantedScopes.has(scopeId(record.scope)))
			.filter(record => wantedLayers === undefined || wantedLayers.has(record.layer))
			.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
		if (selected.length > maxRecords) {
			throw new MemoryTransferError(
				"too-many-records",
				`Export would contain ${selected.length} records, exceeding maxRecords ${maxRecords}`,
			);
		}
		const payload: MemoryExportPayload = {
			format: "zeta-memory-layered",
			version: 1,
			exportedAt: this.resolveNow(options.now).toISOString(),
			records: selected.map(cloneRecord),
			...(options.includeAudits === true
				? {
						promotions: this.promotionAudit(
							options.scopes !== undefined ? { scopes: options.scopes } : {},
						),
					}
				: {}),
		};
		return payload;
	}

	importData(payload: unknown, options: ImportOptions = {}): ImportSummary {
		const validated = validateImportPayload(payload, options);
		const plannedContentKeys = new Set<string>();
		const plannedCoreKeys = new Set<string>();
		const plans: ImportedRecord[] = [];
		let skippedDuplicates = 0;
		for (const seed of validated.records) {
			const contentKey = this.contentKey(seed.scope, seed.layer, seed.content, seed.sessionId);
			if (this.contentIndex.has(contentKey) || plannedContentKeys.has(contentKey)) {
				skippedDuplicates += 1;
				continue;
			}
			if (seed.layer === "L2" && seed.coreKey !== undefined) {
				const coreKey = this.coreKey(seed.scope, seed.coreKey);
				if (this.coreIndex.has(coreKey) || plannedCoreKeys.has(coreKey)) {
					skippedDuplicates += 1;
					continue;
				}
				plannedCoreKeys.add(coreKey);
			}
			plannedContentKeys.add(contentKey);
			plans.push(seed);
		}
		if (this.records.size + plans.length > this.maxRecords) {
			throw new MemoryTransferError(
				"store-limit",
				`Import would exceed the store limit of ${this.maxRecords} records`,
			);
		}
		for (const seed of plans) {
			const id = seed.id !== undefined && !this.records.has(seed.id) ? seed.id : this.nextId();
			const record: MemoryRecord = {
				id,
				layer: seed.layer,
				scope: { kind: seed.scope.kind, key: seed.scope.key },
				content: seed.content,
				...(seed.title !== undefined ? { title: seed.title } : {}),
				tags: [...seed.tags],
				...(seed.coreKey !== undefined ? { coreKey: seed.coreKey } : {}),
				...(seed.sessionId !== undefined ? { sessionId: seed.sessionId } : {}),
				...(seed.source !== undefined ? { source: seed.source } : {}),
				createdAt: seed.createdAt,
				updatedAt: seed.updatedAt,
				...(seed.occurredAt !== undefined ? { occurredAt: seed.occurredAt } : {}),
				importance: seed.importance,
				...(seed.promotedFrom !== undefined
					? {
							promotedFrom: {
								scopeKey: seed.promotedFrom.scopeKey,
								...(seed.promotedFrom.recordId !== undefined
									? { recordId: seed.promotedFrom.recordId }
									: {}),
							},
						}
					: {}),
			};
			this.putRecord(record);
		}
		return {
			imported: plans.length,
			skippedDuplicates,
			skippedPersona: validated.skippedPersona,
			warnings: [...validated.warnings],
		};
	}

	async hydrate(options?: ImportOptions): Promise<ImportSummary | undefined> {
		if (this.adapter === undefined) return undefined;
		const raw = await this.adapter.load();
		if (raw === undefined || raw === null || raw.trim().length === 0) return undefined;
		return this.importData(raw, options);
	}

	async persist(options?: ExportOptions): Promise<void> {
		if (this.adapter === undefined) throw new Error("No persistence adapter configured");
		await this.adapter.save(JSON.stringify(this.exportData(options)));
	}
}

export function createMemoryStore(options: MemoryStoreOptions = {}): LayeredMemoryStore {
	return new LayeredMemoryStore(options);
}
