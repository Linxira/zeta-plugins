/**
 * Export/import format bounds and validation. Import is strict and atomic:
 * malformed roots, unsupported versions, oversized payloads and malformed
 * records throw before any store mutation. Persona-scoped records are
 * structurally validated and then skipped, because only explicit promotion may
 * write the persona scope.
 */
import {
	MAX_RECORD_ID_CHARS,
	isMemoryLayer,
	normalizeRememberInput,
	normalizeTimestamp,
	type MemoryLayer,
	type PromotedFrom,
} from "./model.ts";
import { isValidScope, type MemoryScope } from "./scopes.ts";

export const EXPORT_FORMAT = "zeta-memory-layered";
export const EXPORT_VERSION = 1 as const;
export const DEFAULT_MAX_IMPORT_RECORDS = 1000;
export const DEFAULT_MAX_IMPORT_BYTES = 1_000_000;
export const DEFAULT_MAX_EXPORT_RECORDS = 5000;

export class MemoryTransferError extends Error {
	readonly code: string;
	readonly index?: number;

	constructor(code: string, message: string, index?: number) {
		super(message);
		this.name = "MemoryTransferError";
		this.code = code;
		this.index = index;
	}
}

export interface ImportOptions {
	readonly maxRecords?: number;
	readonly maxBytes?: number;
}

export interface ImportedRecord {
	readonly id?: string;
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

export interface ValidatedImport {
	readonly records: readonly ImportedRecord[];
	readonly skippedPersona: number;
	readonly warnings: readonly string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveLimit(value: number | undefined, fallback: number, name: string): number {
	if (value === undefined) return fallback;
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		throw new MemoryTransferError("invalid-options", `${name} must be a non-negative finite number`);
	}
	return Math.trunc(value);
}

function malformedRecord(index: number, detail: string): never {
	throw new MemoryTransferError("malformed-record", `record[${index}]: ${detail}`, index);
}

function validatePromotedFrom(raw: unknown, layer: MemoryLayer, index: number): PromotedFrom | undefined {
	if (raw === undefined) return undefined;
	if (layer !== "L2") malformedRecord(index, "promotedFrom is only valid on L2 records");
	if (!isPlainObject(raw)) malformedRecord(index, "promotedFrom must be an object");
	if (typeof raw.scopeKey !== "string" || raw.scopeKey.trim().length === 0 || raw.scopeKey.length > 512) {
		malformedRecord(index, "promotedFrom.scopeKey must be a non-empty string");
	}
	if (/[\u0000-\u001f\u007f]/.test(raw.scopeKey)) {
		malformedRecord(index, "promotedFrom.scopeKey contains control characters");
	}
	if (raw.recordId !== undefined) {
		if (typeof raw.recordId !== "string" || raw.recordId.trim().length === 0 || raw.recordId.length > MAX_RECORD_ID_CHARS) {
			malformedRecord(index, "promotedFrom.recordId must be a non-empty string");
		}
		if (/[\u0000-\u001f\u007f]/.test(raw.recordId)) {
			malformedRecord(index, "promotedFrom.recordId contains control characters");
		}
		return { scopeKey: raw.scopeKey, recordId: raw.recordId.trim() };
	}
	return { scopeKey: raw.scopeKey };
}

function resolveImportPayload(payload: unknown): unknown {
	if (typeof payload === "string") {
		try {
			return JSON.parse(payload) as unknown;
		} catch {
			throw new MemoryTransferError("malformed-json", "Import payload is not valid JSON");
		}
	}
	return payload;
}

function measurePayload(root: unknown): number {
	let serialized: string | undefined;
	try {
		serialized = JSON.stringify(root);
	} catch {
		throw new MemoryTransferError("malformed-payload", "Import payload cannot be serialized");
	}
	if (serialized === undefined) {
		throw new MemoryTransferError("malformed-payload", "Import payload is not serializable");
	}
	return new TextEncoder().encode(serialized).length;
}

/**
 * Validate a full export payload against bounds without mutating any store.
 * Persona-scoped records are structurally validated then skipped with a warning.
 */
export function validateImportPayload(payload: unknown, options: ImportOptions = {}): ValidatedImport {
	const maxRecords = resolveLimit(options.maxRecords, DEFAULT_MAX_IMPORT_RECORDS, "maxRecords");
	const maxBytes = resolveLimit(options.maxBytes, DEFAULT_MAX_IMPORT_BYTES, "maxBytes");

	const root = resolveImportPayload(payload);
	const byteLength =
		typeof payload === "string" ? new TextEncoder().encode(payload).length : measurePayload(root);
	if (byteLength > maxBytes) {
		throw new MemoryTransferError("payload-too-large", `Import payload is ${byteLength} bytes, exceeding maxBytes ${maxBytes}`);
	}
	if (!isPlainObject(root)) {
		throw new MemoryTransferError("malformed-payload", "Import payload must be a JSON object");
	}
	if (root.format !== EXPORT_FORMAT) {
		throw new MemoryTransferError("unsupported-format", `Import payload format must be "${EXPORT_FORMAT}"`);
	}
	if (root.version !== EXPORT_VERSION) {
		throw new MemoryTransferError("unsupported-version", `Import payload version must be ${EXPORT_VERSION}`);
	}
	if (!Array.isArray(root.records)) {
		throw new MemoryTransferError("malformed-payload", "Import payload requires a records array");
	}
	if (root.records.length > maxRecords) {
		throw new MemoryTransferError(
			"too-many-records",
			`Import payload has ${root.records.length} records, exceeding maxRecords ${maxRecords}`,
		);
	}

	const records: ImportedRecord[] = [];
	const warnings: string[] = [];
	let skippedPersona = 0;

	for (let index = 0; index < root.records.length; index++) {
		const item: unknown = root.records[index];
		if (!isPlainObject(item)) malformedRecord(index, "must be an object");
		if (!isMemoryLayer(item.layer)) malformedRecord(index, "layer must be L1, L2, L3 or L4");
		if (!isPlainObject(item.scope) || !isValidScope(item.scope)) {
			malformedRecord(index, "scope must be a valid { kind, key } memory scope");
		}
		const scope: MemoryScope = { kind: item.scope.kind, key: item.scope.key };

		const normalized = normalizeRememberInput(
			{
				layer: item.layer,
				scope,
				content: item.content as string,
				title: item.title as string | undefined,
				tags: item.tags as readonly string[] | undefined,
				coreKey: item.coreKey as string | undefined,
				sessionId: item.sessionId as string | undefined,
				source: item.source as string | undefined,
				occurredAt: item.occurredAt as string | undefined,
				importance: item.importance as number | undefined,
			},
			{ allowPersonaScope: true },
		);
		if (!normalized.ok) malformedRecord(index, `invalid field (${normalized.reason})`);

		let id: string | undefined;
		if (item.id !== undefined) {
			if (typeof item.id !== "string") malformedRecord(index, "id must be a string");
			const trimmed = item.id.trim();
			if (trimmed.length === 0 || trimmed.length > MAX_RECORD_ID_CHARS || !/^[A-Za-z0-9._:-]+$/.test(trimmed)) {
				malformedRecord(index, "id must be 1-128 characters of [A-Za-z0-9._:-]");
			}
			id = trimmed;
		}

		const createdAt = normalizeTimestamp(item.createdAt);
		if (createdAt === undefined) malformedRecord(index, "createdAt must be an ISO timestamp");
		const updatedAt = item.updatedAt === undefined ? createdAt : normalizeTimestamp(item.updatedAt);
		if (updatedAt === undefined) malformedRecord(index, "updatedAt must be an ISO timestamp");
		const promotedFrom = validatePromotedFrom(item.promotedFrom, item.layer, index);

		if (scope.kind === "persona") {
			skippedPersona++;
			warnings.push(`record[${index}]: persona scope skipped; explicit promotion is required`);
			continue;
		}

		const value = normalized.value;
		records.push({
			...(id !== undefined ? { id } : {}),
			layer: value.layer,
			scope: value.scope,
			content: value.content,
			tags: value.tags,
			createdAt,
			updatedAt,
			importance: value.importance,
			...(value.title !== undefined ? { title: value.title } : {}),
			...(value.coreKey !== undefined ? { coreKey: value.coreKey } : {}),
			...(value.sessionId !== undefined ? { sessionId: value.sessionId } : {}),
			...(value.source !== undefined ? { source: value.source } : {}),
			...(value.layer === "L3" ? { occurredAt: value.occurredAt ?? createdAt } : {}),
			...(promotedFrom !== undefined ? { promotedFrom } : {}),
		});
	}

	return { records, skippedPersona, warnings };
}

