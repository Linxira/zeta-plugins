/**
 * Layered memory plugin extension.
 *
 * Registers status/search/remember/review/promote tools and the
 * `/memory-layered` command over an in-memory layered store. Scope bindings
 * come exclusively from the host session (`sessionManager.getMemoryScopes` or
 * the legacy namespace); callers cannot widen their read set from tool input.
 * Only an explicit, reviewed promote call writes the persona scope.
 */
import type { ExtensionAPI } from "@linxiraos/zeta";
import {
	MAX_EXTRACTION_TEXT_CHARS,
	applyExtraction,
	buildExtractionPrompt,
	parseExtraction,
} from "./src/extract.ts";
import {
	LAYER_SPECS,
	MEMORY_LAYERS,
	isMemoryLayer,
	type MemoryLayer,
} from "./src/model.ts";
import {
	DEFAULT_RECALL_MAX_TOKENS,
	MAX_RECALL_LIMIT,
	packRecall,
	type RecallCandidate,
} from "./src/recall.ts";
import { resolveHostScopeAccess, type HostScopeAccess } from "./src/scopes.ts";
import {
	createMemoryStore,
	type LayeredMemoryStore,
	type MemoryPersistenceAdapter,
	type StoreStatus,
} from "./src/store.ts";

export const PLUGIN_TOOLS = {
	status: "memory_layered_status",
	search: "memory_layered_search",
	remember: "memory_layered_remember",
	review: "memory_layered_review",
	promote: "memory_layered_promote",
	extract: "memory_layered_extract",
	recall: "memory_layered_recall",
} as const;

export const PLUGIN_COMMAND = "memory-layered";
export const LOCAL_SESSION_ID = "local-session";

export interface MemoryLayeredPluginOptions {
	/** Host-injected store (useful for tests or a shared process-wide store). */
	readonly store?: LayeredMemoryStore;
	/** Optional callback persistence boundary; never a filesystem/network handle from tool input. */
	readonly adapter?: MemoryPersistenceAdapter;
	readonly now?: () => Date;
	readonly maxRecords?: number;
}

export interface MemoryLayeredPluginHandle {
	readonly store: LayeredMemoryStore;
	/** Resolves after the one lazy hydration attempt (immediately when no adapter exists). */
	readonly ready: Promise<void>;
}

interface EphemeralTurnOptions {
	promptText: string;
	purpose?: string;
	tools?: false;
	signal?: AbortSignal;
}

interface EphemeralTurnHost {
	runEphemeralTurn?: (options: EphemeralTurnOptions) => Promise<{ replyText?: string } | undefined>;
}

function resolveToolContext(ctx: unknown): { readonly access: HostScopeAccess; readonly sessionId?: string } {
	let scopes: unknown;
	let namespace: string | undefined;
	let rawSessionId: unknown;
	if (typeof ctx === "object" && ctx !== null && "sessionManager" in ctx) {
		const manager = ctx.sessionManager;
		if (typeof manager === "object" && manager !== null) {
			if ("getMemoryScopes" in manager && typeof manager.getMemoryScopes === "function") {
				scopes = Reflect.apply(manager.getMemoryScopes, manager, []);
			}
			if ("getMemoryNamespace" in manager && typeof manager.getMemoryNamespace === "function") {
				const value: unknown = Reflect.apply(manager.getMemoryNamespace, manager, []);
				if (typeof value === "string") namespace = value;
			}
			if ("getSessionId" in manager && typeof manager.getSessionId === "function") {
				rawSessionId = Reflect.apply(manager.getSessionId, manager, []);
			}
		}
	}
	const sessionId =
		typeof rawSessionId === "string" && rawSessionId.trim().length > 0 ? rawSessionId.trim() : undefined;
	return {
		access: resolveHostScopeAccess(scopes, namespace),
		...(sessionId !== undefined ? { sessionId } : {}),
	};
}

function effectiveSessionId(sessionId: string | undefined): string {
	return sessionId ?? LOCAL_SESSION_ID;
}

function withWarnings(
	details: Record<string, unknown>,
	warnings: readonly string[],
): Record<string, unknown> {
	return warnings.length > 0 ? { ...details, warnings: [...warnings] } : details;
}

function ephemeralRunner(ctx: unknown): EphemeralTurnHost["runEphemeralTurn"] {
	if (typeof ctx !== "object" || ctx === null) return undefined;
	const runner = (ctx as EphemeralTurnHost).runEphemeralTurn;
	return typeof runner === "function" ? runner : undefined;
}

function notifyWarnings(ctx: unknown, warnings: readonly string[]): void {
	if (
		warnings.length === 0 ||
		typeof ctx !== "object" ||
		ctx === null ||
		!("ui" in ctx) ||
		typeof ctx.ui !== "object" ||
		ctx.ui === null ||
		!("notify" in ctx.ui) ||
		typeof ctx.ui.notify !== "function"
	) {
		return;
	}
	for (const warning of warnings) {
		Reflect.apply(ctx.ui.notify, ctx.ui, [warning, "warning"]);
	}
}

function translate(ctx: unknown, key: string, fallback: string): string {
	if (typeof ctx !== "object" || ctx === null || !("t" in ctx) || typeof ctx.t !== "function") {
		return fallback;
	}
	const result: unknown = Reflect.apply(ctx.t, ctx, [key, fallback]);
	return typeof result === "string" ? result : fallback;
}

function paramValue(params: unknown, key: string): unknown {
	if (typeof params !== "object" || params === null || !(key in params)) return undefined;
	return params[key];
}

function interpolate(template: string, values: Record<string, string | number>): string {
	return template.replace(/\{(\w+)\}/g, (match, key: string) =>
		Object.prototype.hasOwnProperty.call(values, key) ? String(values[key]) : match,
	);
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function jsonResult(details: Record<string, unknown>) {
	return {
		content: [{ type: "text" as const, text: JSON.stringify(details) }],
		details,
	};
}

function parseLayerParam(raw: unknown): { readonly ok: true; readonly layer?: MemoryLayer } | { readonly ok: false; readonly reason: string } {
	if (raw === undefined) return { ok: true };
	if (!isMemoryLayer(raw)) return { ok: false, reason: "invalid-layer" };
	return { ok: true, layer: raw };
}

function parseLayersParam(raw: unknown): { readonly ok: true; readonly layers?: MemoryLayer[] } | { readonly ok: false; readonly reason: string } {
	if (raw === undefined) return { ok: true };
	if (!Array.isArray(raw)) return { ok: false, reason: "invalid-layer" };
	const layers: MemoryLayer[] = [];
	for (const entry of raw) {
		if (!isMemoryLayer(entry)) return { ok: false, reason: "invalid-layer" };
		layers.push(entry);
	}
	return { ok: true, layers };
}

function parseTagParam(raw: unknown): { readonly ok: true; readonly tags?: readonly string[] } | { readonly ok: false } {
	if (raw === undefined) return { ok: true };
	if (!Array.isArray(raw)) return { ok: false };
	const tags: string[] = [];
	for (const entry of raw) {
		if (typeof entry !== "string") return { ok: false };
		tags.push(entry);
	}
	return { ok: true, tags };
}

function formatRecordLine(index: number, record: { layer: MemoryLayer; content: string; id: string }): string {
	const snippet = record.content.replace(/\s+/g, " ").slice(0, 140);
	return `${index + 1}. [${record.layer}] ${record.id}: ${snippet}`;
}

function statusSummary(status: StoreStatus): string {
	return interpolate("Total {total}: L1 {L1}, L2 {L2}, L3 {L3}, L4 {L4}; due for review {due}.", {
		total: status.total,
		L1: status.byLayer.L1,
		L2: status.byLayer.L2,
		L3: status.byLayer.L3,
		L4: status.byLayer.L4,
		due: status.dueForReview,
	});
}

export function createMemoryLayeredPlugin(
	pi: ExtensionAPI,
	options: MemoryLayeredPluginOptions = {},
): MemoryLayeredPluginHandle {
	const Type = pi.typebox.Type;
	const store =
		options.store ??
		createMemoryStore({
			...(options.now !== undefined ? { now: options.now } : {}),
			...(options.maxRecords !== undefined ? { maxRecords: options.maxRecords } : {}),
			...(options.adapter !== undefined ? { adapter: options.adapter } : {}),
		});
	const persistence = options.adapter ?? store.persistenceAdapter;
	let hydration: Promise<readonly string[]> | undefined;
	const ensureReady = (): Promise<readonly string[]> => {
		hydration ??= hydrateOnce();
		return hydration;
	};
	async function hydrateOnce(): Promise<readonly string[]> {
		if (persistence === undefined) return [];
		try {
			const raw = await persistence.load();
			if (raw === undefined || raw === null || raw.trim().length === 0) return [];
			return store.importData(raw).warnings;
		} catch (error) {
			return [`Memory hydration failed: ${errorMessage(error)}`];
		}
	}
	async function persistSnapshot(): Promise<string | undefined> {
		if (persistence === undefined) return undefined;
		try {
			await persistence.save(JSON.stringify(store.exportData({ maxRecords: store.maxRecords })));
			return undefined;
		} catch (error) {
			return `Memory persistence failed: ${errorMessage(error)}`;
		}
	}
	const nowValue = (): Date => options.now?.() ?? new Date();
	const anySchema = (schemaOptions: Record<string, unknown>): unknown => {
		if (
			typeof Type === "object" &&
			Type !== null &&
			"Unknown" in Type &&
			typeof Type.Unknown === "function"
		) {
			return Reflect.apply(Type.Unknown, Type, [schemaOptions]);
		}
		return Type.Object({});
	};
	function collectRecallCandidates(
		access: HostScopeAccess,
		sessionId: string,
		query: string,
		layers: readonly MemoryLayer[] | undefined,
	): RecallCandidate[] {
		const wanted = new Set<MemoryLayer>(layers ?? MEMORY_LAYERS);
		const candidates: RecallCandidate[] = [];
		if (wanted.has("L1")) {
			for (const record of store.list({
				scopes: access.read,
				audience: access.audience,
				sessionId,
				layers: ["L1"],
			})) {
				candidates.push({ record });
			}
		}
		const searched = MEMORY_LAYERS.filter(layer => layer !== "L1" && wanted.has(layer));
		if (searched.length > 0) {
			for (const hit of store.search({
				query,
				scopes: access.read,
				audience: access.audience,
				sessionId,
				layers: searched,
				limit: MAX_RECALL_LIMIT,
			})) {
				candidates.push({
					record: hit.record,
					lexicalScore: hit.score,
					matchedTerms: hit.matchedTerms,
				});
			}
		}
		return candidates;
	}

	pi.registerTool({
		name: PLUGIN_TOOLS.status,
		label: "Layered memory status",
		description:
			"Show visible layered-memory counts (L1 session summary, L2 core, L3 diary, L4 knowledge), review-due count, and the current host scope binding. Read-only.",
		approval: "read",
		parameters: Type.Object({}),
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			try {
				const hydrationWarnings = await ensureReady();
				const { access, sessionId } = resolveToolContext(ctx);
				const status = store.status({
					scopes: access.read,
					audience: access.audience,
					sessionId: effectiveSessionId(sessionId),
				});
				return jsonResult(withWarnings({
					ok: true,
					...status,
					layers: MEMORY_LAYERS.map(layer => ({
						id: layer,
						name: LAYER_SPECS[layer].name,
						reviewWindowDays: LAYER_SPECS[layer].reviewWindowDays,
						maxContentChars: LAYER_SPECS[layer].maxContentChars,
					})),
					access: {
						audience: access.audience,
						source: access.source,
						read: access.read,
						write: access.write,
						promotion: access.promotion ?? null,
					},
					message: translate(ctx, "tool.status.summary", "Layered memory status"),
				}, hydrationWarnings));
			} catch (error) {
				return jsonResult({ ok: false, reason: "invalid-request", message: errorMessage(error) });
			}
		},
	});

	pi.registerTool({
		name: PLUGIN_TOOLS.search,
		label: "Search layered memory",
		description:
			"Search visible layered memories in the host session's validated read scopes. L1 summaries are limited to the current session; group/Team turns never read DM scopes. Read-only.",
		approval: "read",
		parameters: Type.Object({
			query: Type.String({ description: "Words or phrase to search for; empty lists recent visible memories." }),
			layers: Type.Optional(Type.Array(Type.String(), { description: "Optional layers: L1, L2, L3, L4" })),
			limit: Type.Optional(Type.Number({ description: "Maximum hits (1-100, default 10)" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			try {
				const hydrationWarnings = await ensureReady();
				const { access, sessionId } = resolveToolContext(ctx);
				const parsedLayers = parseLayersParam(paramValue(params, "layers"));
				if (!parsedLayers.ok) {
					return jsonResult({
						ok: false,
						reason: parsedLayers.reason,
						message: translate(ctx, `reason.${parsedLayers.reason}`, parsedLayers.reason),
					});
				}
				const rawQuery = paramValue(params, "query");
				const query = typeof rawQuery === "string" ? rawQuery : "";
				const rawLimit = paramValue(params, "limit");
				if (rawLimit !== undefined && typeof rawLimit !== "number") {
					return jsonResult({ ok: false, reason: "invalid-request", message: "limit must be a number" });
				}
				const hits = store.search({
					query,
					scopes: access.read,
					audience: access.audience,
					sessionId: effectiveSessionId(sessionId),
					...(parsedLayers.layers !== undefined ? { layers: parsedLayers.layers } : {}),
					...(rawLimit !== undefined ? { limit: rawLimit } : {}),
				});
				const message = interpolate(
					translate(ctx, "tool.search.summary", "Found {count} memories."),
					{ count: hits.length },
				);
				return jsonResult(withWarnings({
					ok: true,
					count: hits.length,
					hits: hits.map(hit => ({
						score: hit.score,
						matchedTerms: hit.matchedTerms,
						record: hit.record,
					})),
					message,
				}, hydrationWarnings));
			} catch (error) {
				return jsonResult({
					ok: false,
					reason: "invalid-request",
					message: errorMessage(error),
				});
			}
		},
	});

	pi.registerTool({
		name: PLUGIN_TOOLS.remember,
		label: "Remember layered memory",
		description:
			"Store a memory in the current conversation/DM write scope only. L1 is a session summary, L2 core facts, L3 diary events, L4 knowledge. The persona scope is refused here; use explicit reviewed promotion.",
		approval: "write",
		parameters: Type.Object({
			layer: Type.String({ description: "Memory layer: L1 | L2 | L3 | L4" }),
			content: Type.String({ description: "Memory content (secrets are redacted)" }),
			title: Type.Optional(Type.String({ description: "Optional short title" })),
			coreKey: Type.Optional(Type.String({ description: "L2 only: stable core key for upsert" })),
			tags: Type.Optional(Type.Array(Type.String(), { description: "Optional tags (max 16)" })),
			source: Type.Optional(Type.String({ description: "Optional source label" })),
			importance: Type.Optional(Type.Number({ description: "Optional 0..1 importance" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			try {
				const hydrationWarnings = await ensureReady();
				const { access, sessionId } = resolveToolContext(ctx);
				const rawLayer = paramValue(params, "layer");
				if (!isMemoryLayer(rawLayer)) {
					return jsonResult({
						ok: false,
						reason: "invalid-layer",
						message: translate(ctx, "reason.invalid-layer", "Unknown memory layer"),
					});
				}
				const layer = rawLayer;
				const rawContent = paramValue(params, "content");
				if (typeof rawContent !== "string") {
					return jsonResult({
						ok: false,
						reason: "invalid-content",
						message: translate(ctx, "reason.invalid-content", "content must be a string"),
					});
				}
				const rawTitle = paramValue(params, "title");
				if (rawTitle !== undefined && typeof rawTitle !== "string") {
					return jsonResult({ ok: false, reason: "invalid-title", message: "title must be a string" });
				}
				const rawCoreKey = paramValue(params, "coreKey");
				if (rawCoreKey !== undefined && typeof rawCoreKey !== "string") {
					return jsonResult({ ok: false, reason: "invalid-core-key", message: "coreKey must be a string" });
				}
				const rawTags = parseTagParam(paramValue(params, "tags"));
				if (!rawTags.ok) {
					return jsonResult({ ok: false, reason: "invalid-tags", message: "tags must be an array of strings" });
				}
				const rawSource = paramValue(params, "source");
				if (rawSource !== undefined && typeof rawSource !== "string") {
					return jsonResult({ ok: false, reason: "invalid-source", message: "source must be a string" });
				}
				const rawImportance = paramValue(params, "importance");
				if (rawImportance !== undefined && typeof rawImportance !== "number") {
					return jsonResult({ ok: false, reason: "invalid-importance", message: "importance must be a number" });
				}
				const result = store.remember({
					layer,
					scope: access.write,
					content: rawContent,
					...(rawTitle !== undefined ? { title: rawTitle } : {}),
					...(rawCoreKey !== undefined ? { coreKey: rawCoreKey } : {}),
					...(rawTags.tags !== undefined ? { tags: rawTags.tags } : {}),
					...(rawSource !== undefined ? { source: rawSource } : {}),
					...(rawImportance !== undefined ? { importance: rawImportance } : {}),
					...(layer === "L1" ? { sessionId: effectiveSessionId(sessionId) } : {}),
				});
				if (!result.ok) {
					return jsonResult({
						ok: false,
						reason: result.reason,
						message: translate(ctx, `reason.${result.reason}`, result.reason),
					});
				}
				const persistWarning = await persistSnapshot();
				const warnings = [
					...hydrationWarnings,
					...(persistWarning !== undefined ? [persistWarning] : []),
				];
				const fallback =
					result.status === "added"
						? "Memory stored."
						: result.status === "updated"
							? "Memory updated."
							: "Duplicate memory ignored.";
				return jsonResult(withWarnings({
					ok: true,
					status: result.status,
					record: result.record,
					message: translate(ctx, `tool.remember.${result.status}`, fallback),
				}, warnings));
			} catch (error) {
				return jsonResult({ ok: false, reason: "invalid-request", message: errorMessage(error) });
			}
		},
	});

	pi.registerTool({
		name: PLUGIN_TOOLS.review,
		label: "Review layered memory",
		description:
			"List visible memories due for review and L2 core facts in the current conversation scope that can be explicitly promoted. Read-only.",
		approval: "read",
		parameters: Type.Object({
			layer: Type.Optional(Type.String({ description: "Optional layer filter: L1 | L2 | L3 | L4" })),
			dueOnly: Type.Optional(Type.Boolean({ description: "Only items past their layer review window" })),
			promotableOnly: Type.Optional(Type.Boolean({ description: "Only L2 candidates in the current non-persona write scope" })),
			limit: Type.Optional(Type.Number({ description: "Maximum items (1-200, default 50)" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			try {
				const hydrationWarnings = await ensureReady();
				const { access, sessionId } = resolveToolContext(ctx);
				const parsedLayer = parseLayerParam(paramValue(params, "layer"));
				if (!parsedLayer.ok) {
					return jsonResult({
						ok: false,
						reason: parsedLayer.reason,
						message: translate(ctx, `reason.${parsedLayer.reason}`, parsedLayer.reason),
					});
				}
				const rawDueOnly = paramValue(params, "dueOnly");
				const rawPromotableOnly = paramValue(params, "promotableOnly");
				if (
					(rawDueOnly !== undefined && typeof rawDueOnly !== "boolean") ||
					(rawPromotableOnly !== undefined && typeof rawPromotableOnly !== "boolean")
				) {
					return jsonResult({ ok: false, reason: "invalid-request", message: "filters must be booleans" });
				}
				const rawLimit = paramValue(params, "limit");
				if (rawLimit !== undefined && typeof rawLimit !== "number") {
					return jsonResult({ ok: false, reason: "invalid-request", message: "limit must be a number" });
				}
				const items = store.review({
					scopes: access.read,
					audience: access.audience,
					sessionId: effectiveSessionId(sessionId),
					...(access.promotion !== undefined ? { writeScope: access.write } : {}),
					...(parsedLayer.layer !== undefined ? { layers: [parsedLayer.layer] } : {}),
					...(rawDueOnly === true ? { dueOnly: true } : {}),
					...(rawPromotableOnly === true ? { promotableOnly: true } : {}),
					...(rawLimit !== undefined ? { limit: rawLimit } : {}),
				});
				const message = interpolate(
					translate(ctx, "tool.review.summary", "Review items: {count}"),
					{ count: items.length },
				);
				return jsonResult(withWarnings({
					ok: true,
					count: items.length,
					items,
					message,
				}, hydrationWarnings));
			} catch (error) {
				return jsonResult({ ok: false, reason: "invalid-request", message: errorMessage(error) });
			}
		},
	});

	pi.registerTool({
		name: PLUGIN_TOOLS.promote,
		label: "Promote memory to persona",
		description:
			"Explicitly promote one reviewed, distilled fact (or a current-scope L2 record) into the shared persona scope. Requires reviewed=true and a non-empty reviewer; rejects secrets, raw messages, transcripts and multiline content.",
		approval: "write",
		parameters: Type.Object({
			fact: Type.Optional(Type.String({ description: "Single-line persona fact to promote (max 500 chars)" })),
			recordId: Type.Optional(Type.String({ description: "Current-scope L2 record id to promote" })),
			reviewed: Type.Boolean({ description: "Must be true: confirms explicit human review" }),
			reviewer: Type.String({ description: "Reviewer identity (user or review surface actor)" }),
			note: Type.Optional(Type.String({ description: "Optional review note (single line)" })),
			coreKey: Type.Optional(Type.String({ description: "Optional persona L2 core key" })),
			tags: Type.Optional(Type.Array(Type.String(), { description: "Optional persona tags" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			try {
				const hydrationWarnings = await ensureReady();
				const { access } = resolveToolContext(ctx);
				if (access.promotion === undefined) {
					return jsonResult({
						ok: false,
						reason: "no-persona-scope",
						message: translate(
							ctx,
							"tool.promote.noPersona",
							"No persona scope is bound to this session; explicit promotion is unavailable.",
						),
					});
				}
				const rawFact = paramValue(params, "fact");
				if (rawFact !== undefined && typeof rawFact !== "string") {
					return jsonResult({ ok: false, reason: "empty", message: "fact must be a single-line string" });
				}
				const rawRecordId = paramValue(params, "recordId");
				if (rawRecordId !== undefined && typeof rawRecordId !== "string") {
					return jsonResult({ ok: false, reason: "invalid-record-id", message: "recordId must be a string" });
				}
				const rawNote = paramValue(params, "note");
				if (rawNote !== undefined && typeof rawNote !== "string") {
					return jsonResult({ ok: false, reason: "invalid-note", message: "note must be a string" });
				}
				const rawCoreKey = paramValue(params, "coreKey");
				if (rawCoreKey !== undefined && typeof rawCoreKey !== "string") {
					return jsonResult({ ok: false, reason: "invalid-core-key", message: "coreKey must be a string" });
				}
				const rawTags = parseTagParam(paramValue(params, "tags"));
				if (!rawTags.ok) {
					return jsonResult({ ok: false, reason: "invalid-tags", message: "tags must be an array of strings" });
				}
				const rawReviewer = paramValue(params, "reviewer");
				const outcome = store.promote({
					fromScope: access.write,
					toScope: access.promotion,
					reviewed: paramValue(params, "reviewed") === true,
					reviewer: typeof rawReviewer === "string" ? rawReviewer : "",
					...(rawFact !== undefined ? { fact: rawFact } : {}),
					...(rawRecordId !== undefined ? { recordId: rawRecordId } : {}),
					...(rawNote !== undefined ? { note: rawNote } : {}),
					...(rawCoreKey !== undefined ? { coreKey: rawCoreKey } : {}),
					...(rawTags.tags !== undefined ? { tags: rawTags.tags } : {}),
				});
				if (!outcome.ok) {
					return jsonResult({
						ok: false,
						reason: outcome.reason,
						message: translate(ctx, `reason.${outcome.reason}`, outcome.reason),
					});
				}
				const persistWarning = await persistSnapshot();
				const warnings = [
					...hydrationWarnings,
					...(persistWarning !== undefined ? [persistWarning] : []),
				];
				return jsonResult(withWarnings({
					ok: true,
					record: outcome.record,
					audit: outcome.audit,
					deduplicated: outcome.deduplicated,
					updated: outcome.updated,
					message: translate(ctx, "tool.promote.success", "Promoted one reviewed fact into the persona scope."),
				}, warnings));
			} catch (error) {
				return jsonResult({ ok: false, reason: "invalid-request", message: errorMessage(error) });
			}
		},
	});

	pi.registerTool({
		name: PLUGIN_TOOLS.extract,
		label: "Extract layered memory",
		description:
			"Apply a bounded core/diary extraction object, or ask the host side-turn to extract one from text. Core entries upsert L2 by coreKey, deletes remove L2 records, and diary entries append L3. Persona is never written; secrets and low-confidence entries are skipped with warnings.",
		approval: "write",
		parameters: Type.Object({
			extraction: Type.Optional(
				anySchema({ description: "Extraction object or JSON string with core/diary arrays" }),
			),
			text: Type.Optional(Type.String({ description: "Conversation text to extract from (max 20k chars)" })),
			context: Type.Optional(Type.String({ description: "Optional context for the extraction prompt" })),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const warnings: string[] = [];
			try {
				warnings.push(...(await ensureReady()));
				const { access, sessionId } = resolveToolContext(ctx);
				const rawExtraction = paramValue(params, "extraction");
				const rawText = paramValue(params, "text");
				const rawContext = paramValue(params, "context");
				if (rawContext !== undefined && typeof rawContext !== "string") {
					return jsonResult({ ok: false, reason: "invalid-request", message: "context must be a string" });
				}
				let extractionInput: unknown;
				if (rawExtraction !== undefined) {
					extractionInput = rawExtraction;
				} else if (typeof rawText === "string") {
					let sourceText = rawText;
					if (sourceText.length > MAX_EXTRACTION_TEXT_CHARS) {
						sourceText = sourceText.slice(0, MAX_EXTRACTION_TEXT_CHARS);
						warnings.push(
							`Text was capped at ${MAX_EXTRACTION_TEXT_CHARS} characters before extraction.`,
						);
					}
					if (sourceText.trim().length === 0) {
						return jsonResult({
							ok: false,
							reason: "invalid-request",
							message: "text must not be empty",
						});
					}
					const runner = ephemeralRunner(ctx);
					if (runner === undefined) {
						return jsonResult(withWarnings({
							ok: false,
							reason: "extraction-unavailable",
							message: translate(
								ctx,
								"reason.extraction-unavailable",
								"No host side-turn is available; pass an explicit extraction object.",
							),
						}, warnings));
					}
					const prompt = buildExtractionPrompt(sourceText, {
						now: nowValue(),
						...(rawContext !== undefined ? { context: rawContext } : {}),
					});
					let turn: unknown;
					try {
						turn = await Reflect.apply(runner, ctx, [
							{
								promptText: prompt,
								purpose: "memory-layered-extract",
								tools: false,
								...(signal !== undefined ? { signal } : {}),
							} satisfies EphemeralTurnOptions,
						]);
					} catch (error) {
						return jsonResult(withWarnings({
							ok: false,
							reason: "extraction-failed",
							message: errorMessage(error),
						}, warnings));
					}
					const replyText =
						typeof turn === "object" &&
						turn !== null &&
						"replyText" in turn &&
						typeof turn.replyText === "string"
							? turn.replyText
							: undefined;
					if (replyText === undefined || replyText.trim().length === 0) {
						return jsonResult(withWarnings({
							ok: false,
							reason: "invalid-extraction",
							errors: [
								{
									path: "$",
									code: "empty-reply",
									message: "The extraction side-turn returned no text.",
								},
							],
						}, warnings));
					}
					extractionInput = replyText;
				} else {
					return jsonResult({
						ok: false,
						reason: "invalid-request",
						message: "Provide extraction or text.",
					});
				}

				const parsed = parseExtraction(extractionInput);
				if (!parsed.ok) {
					warnings.push(...parsed.warnings);
					return jsonResult(withWarnings({
						ok: false,
						reason: "invalid-extraction",
						errors: parsed.errors,
						message: translate(ctx, "reason.invalid-extraction", "Extraction input is malformed."),
					}, warnings));
				}
				const applied = applyExtraction(store, parsed, {
					scope: access.write,
					sessionId: effectiveSessionId(sessionId),
					now: nowValue(),
					source: "memory-extraction",
				});
				warnings.push(...applied.warnings);
				if (!applied.ok) {
					return jsonResult(withWarnings({
						ok: false,
						reason: applied.reason ?? "invalid-request",
						applied: applied.applied,
						skipped: applied.skipped,
						message: translate(
							ctx,
							`reason.${applied.reason ?? "invalid-request"}`,
							"Extraction could not be applied.",
						),
					}, warnings));
				}
				const persistWarning = await persistSnapshot();
				if (persistWarning !== undefined) warnings.push(persistWarning);
				return jsonResult(withWarnings({
					ok: true,
					applied: applied.applied,
					skipped: applied.skipped,
					changed: applied.changed,
					message: interpolate(
						translate(
							ctx,
							"tool.extract.summary",
							"Extraction applied: {applied} applied, {skipped} skipped.",
						),
						{ applied: applied.applied.length, skipped: applied.skipped.length },
					),
				}, warnings));
			} catch (error) {
				return jsonResult(withWarnings({
					ok: false,
					reason: "extraction-failed",
					message: errorMessage(error),
				}, warnings));
			}
		},
	});

	pi.registerTool({
		name: PLUGIN_TOOLS.recall,
		label: "Recall layered memory",
		description:
			"Build a bounded, citation-bearing context from visible memory. L1 uses the current session only; layers are packed L1, L2, L3, L4 with lexical + importance + recency ranking and normalized-content deduplication. Read-only.",
		approval: "read",
		parameters: Type.Object({
			query: Type.String({ description: "Recall query; empty packs recent visible memory." }),
			layers: Type.Optional(Type.Array(Type.String(), { description: "Optional layers: L1, L2, L3, L4" })),
			limit: Type.Optional(Type.Number({ description: "Maximum records to consider (1-100, default 20)" })),
			maxTokens: Type.Optional(
				Type.Number({ description: "Token budget (default 1200, hard cap 4000)" }),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			try {
				const hydrationWarnings = await ensureReady();
				const { access, sessionId } = resolveToolContext(ctx);
				const parsedLayers = parseLayersParam(paramValue(params, "layers"));
				if (!parsedLayers.ok) {
					return jsonResult({
						ok: false,
						reason: parsedLayers.reason,
						message: translate(ctx, `reason.${parsedLayers.reason}`, parsedLayers.reason),
					});
				}
				const rawQuery = paramValue(params, "query");
				if (typeof rawQuery !== "string") {
					return jsonResult({ ok: false, reason: "invalid-request", message: "query must be a string" });
				}
				const rawLimit = paramValue(params, "limit");
				if (
					rawLimit !== undefined &&
					(typeof rawLimit !== "number" || !Number.isFinite(rawLimit) || rawLimit < 0)
				) {
					return jsonResult({
						ok: false,
						reason: "invalid-request",
						message: "limit must be a non-negative number",
					});
				}
				const rawMaxTokens = paramValue(params, "maxTokens");
				if (
					rawMaxTokens !== undefined &&
					(typeof rawMaxTokens !== "number" || !Number.isFinite(rawMaxTokens) || rawMaxTokens < 1)
				) {
					return jsonResult({
						ok: false,
						reason: "invalid-request",
						message: "maxTokens must be a positive number",
					});
				}
				const effectiveId = effectiveSessionId(sessionId);
				const candidates = collectRecallCandidates(
					access,
					effectiveId,
					rawQuery,
					parsedLayers.layers,
				);
				const recall = packRecall(candidates, {
					query: rawQuery,
					...(parsedLayers.layers !== undefined ? { layers: parsedLayers.layers } : {}),
					...(rawLimit !== undefined ? { limit: rawLimit } : {}),
					...(rawMaxTokens !== undefined ? { maxTokens: rawMaxTokens } : {}),
					now: nowValue(),
				});
				return jsonResult(withWarnings({
					ok: true,
					context: recall.context,
					sections: recall.sections,
					hits: recall.hits,
					usage: recall.usage,
					message: interpolate(
						translate(
							ctx,
							"tool.recall.summary",
							"Recalled {count} memories ({tokens}/{maxTokens} tokens).",
						),
						{
							count: recall.hits.length,
							tokens: recall.usage.usedTokens,
							maxTokens: recall.usage.maxTokens,
						},
					),
				}, hydrationWarnings));
			} catch (error) {
				return jsonResult({ ok: false, reason: "invalid-request", message: errorMessage(error) });
			}
		},
	});

	pi.registerCommand(PLUGIN_COMMAND, {
		description:
			"Layered memory: status | search <q> | recall [q] | remember <L1-L4> <text> | review | promote <fact> | export | import <json> | prune | help",
		handler: async (args, ctx) => {
			const raw = typeof args === "string" ? args.trim() : "";
			const match = /^(\S+)\s*([\s\S]*)$/.exec(raw);
			const sub = (match?.[1] ?? "help").toLowerCase();
			const rest = (match?.[2] ?? "").trim();
			const helpText = translate(
				ctx,
				"command.help",
				"Usage: /memory-layered status | search <query> | recall [query] | remember <L1-L4> <text> | review | promote <fact> | export | import <json> | prune | help",
			);
			let access: HostScopeAccess;
			let sessionId: string | undefined;
			try {
				const resolved = resolveToolContext(ctx);
				access = resolved.access;
				sessionId = resolved.sessionId;
			} catch (error) {
				ctx.ui.notify(
					interpolate(translate(ctx, "command.invalidScope", "Invalid host scope binding: {message}"), {
						message: errorMessage(error),
					}),
					"error",
				);
				return;
			}

			if (sub === "help" || raw.length === 0) {
				ctx.ui.notify(helpText, "info");
				return;
			}
			notifyWarnings(ctx, await ensureReady());
			const effectiveId = effectiveSessionId(sessionId);
			if (sub === "status") {
				const status = store.status({
					scopes: access.read,
					audience: access.audience,
					sessionId: effectiveId,
				});
				ctx.ui.notify(statusSummary(status), "info");
				return;
			}
			if (sub === "search") {
				if (rest.length === 0) {
					ctx.ui.notify(translate(ctx, "command.search.usage", "Usage: /memory-layered search <query>"), "warning");
					return;
				}
				const hits = store.search({
					query: rest,
					scopes: access.read,
					audience: access.audience,
					sessionId: effectiveId,
					limit: 10,
				});
				if (hits.length === 0) {
					ctx.ui.notify(translate(ctx, "command.search.empty", "No matching memories."), "info");
					return;
				}
				ctx.ui.notify(hits.map((hit, index) => formatRecordLine(index, hit.record)).join("\n"), "info");
				return;
			}
			if (sub === "recall") {
				const candidates = collectRecallCandidates(access, effectiveId, rest, undefined);
				const recall = packRecall(candidates, {
					query: rest,
					maxTokens: DEFAULT_RECALL_MAX_TOKENS,
					now: nowValue(),
				});
				if (recall.context.length === 0) {
					ctx.ui.notify(translate(ctx, "command.recall.empty", "No memories to recall."), "info");
					return;
				}
				ctx.ui.notify(recall.context, "info");
				return;
			}
			if (sub === "remember") {
				const rememberMatch = /^(L[1-4])\s+([\s\S]+)$/i.exec(rest);
				if (!rememberMatch) {
					ctx.ui.notify(
						translate(ctx, "command.remember.usage", "Usage: /memory-layered remember <L1-L4> <text>"),
						"warning",
					);
					return;
				}
				const layer = rememberMatch[1]!.toUpperCase();
				if (!isMemoryLayer(layer)) {
					ctx.ui.notify(translate(ctx, "reason.invalid-layer", "Unknown memory layer"), "warning");
					return;
				}
				const content = rememberMatch[2]!.trim();
				const result = store.remember({
					layer,
					scope: access.write,
					content,
					...(layer === "L1" ? { sessionId: effectiveId } : {}),
				});
				if (!result.ok) {
					ctx.ui.notify(
						translate(ctx, `reason.${result.reason}`, `Memory rejected: ${result.reason}`),
						"warning",
					);
					return;
				}
				const persistWarning = await persistSnapshot();
				if (persistWarning !== undefined) notifyWarnings(ctx, [persistWarning]);
				ctx.ui.notify(
					translate(ctx, `tool.remember.${result.status}`, `Memory ${result.status}.`),
					"info",
				);
				return;
			}
			if (sub === "review") {
				const items = store.review({
					scopes: access.read,
					audience: access.audience,
					sessionId: effectiveId,
					...(access.promotion !== undefined ? { writeScope: access.write } : {}),
					limit: 50,
				});
				if (items.length === 0) {
					ctx.ui.notify(translate(ctx, "command.review.empty", "No memories to review."), "info");
					return;
				}
				const lines = items.map((item, index) => {
					const flags = [item.dueForReview ? "due" : "ok", item.promotable ? "promotable" : "read-only"].join(",");
					const snippet = item.record.content.replace(/\s+/g, " ").slice(0, 140);
					return `${index + 1}. [${item.record.layer}] ${item.record.id} (${flags}): ${snippet}`;
				});
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}
			if (sub === "promote") {
				if (rest.length === 0) {
					ctx.ui.notify(
						translate(ctx, "command.promote.usage", "Usage: /memory-layered promote <single-line fact>"),
						"warning",
					);
					return;
				}
				if (access.promotion === undefined) {
					ctx.ui.notify(
						translate(
							ctx,
							"tool.promote.noPersona",
							"No persona scope is bound to this session; explicit promotion is unavailable.",
						),
						"warning",
					);
					return;
				}
				const outcome = store.promote({
					fromScope: access.write,
					toScope: access.promotion,
					fact: rest,
					reviewed: true,
					reviewer: translate(ctx, "command.promote.reviewer", "user-command"),
				});
				if (!outcome.ok) {
					ctx.ui.notify(
						translate(ctx, `reason.${outcome.reason}`, `Promotion rejected: ${outcome.reason}`),
						"warning",
					);
					return;
				}
				const persistWarning = await persistSnapshot();
				if (persistWarning !== undefined) notifyWarnings(ctx, [persistWarning]);
				ctx.ui.notify(
					translate(ctx, "tool.promote.success", "Promoted one reviewed fact into the persona scope."),
					"info",
				);
				return;
			}
			if (sub === "export") {
				const payload = store.exportData({ scopes: access.read, includeAudits: false });
				ctx.ui.notify(JSON.stringify(payload), "info");
				return;
			}
			if (sub === "import") {
				if (access.audience !== "local") {
					ctx.ui.notify(
						translate(
							ctx,
							"command.import.localOnly",
							"Import is restricted to local (unscoped) sessions. Use explicit promotion for shared scopes.",
						),
						"warning",
					);
					return;
				}
				if (rest.length === 0) {
					ctx.ui.notify(
						translate(ctx, "command.import.usage", "Usage: /memory-layered import <json>"),
						"warning",
					);
					return;
				}
				try {
					const summary = store.importData(rest);
					const persistWarning = await persistSnapshot();
					if (persistWarning !== undefined) notifyWarnings(ctx, [persistWarning]);
					ctx.ui.notify(
						interpolate(
							translate(
								ctx,
								"command.import.summary",
								"Imported {imported}, duplicates skipped {duplicates}, persona skipped {persona}.",
							),
							{
								imported: summary.imported,
								duplicates: summary.skippedDuplicates,
								persona: summary.skippedPersona,
							},
						),
						"info",
					);
				} catch (error) {
					ctx.ui.notify(
						interpolate(translate(ctx, "command.import.failed", "Import failed: {message}"), {
							message: errorMessage(error),
						}),
						"error",
					);
				}
				return;
			}
			if (sub === "prune") {
				if (access.audience !== "local") {
					ctx.ui.notify(
						translate(ctx, "command.prune.localOnly", "Prune is restricted to local (unscoped) sessions."),
						"warning",
					);
					return;
				}
				const result = store.prune();
				const persistWarning = await persistSnapshot();
				if (persistWarning !== undefined) notifyWarnings(ctx, [persistWarning]);
				ctx.ui.notify(
					interpolate(
						translate(ctx, "command.prune.summary", "Pruned {removed} memories; {remaining} remain."),
						{ removed: result.removed, remaining: result.remaining },
					),
					"info",
				);
				return;
			}
			ctx.ui.notify(
				interpolate(translate(ctx, "command.unknown", "Unknown subcommand: {sub}\n{help}"), {
					sub,
					help: helpText,
				}),
				"warning",
			);
		},
	});

	return {
		store,
		get ready() {
			return ensureReady().then(() => undefined);
		},
	};
}

export default function memoryLayeredPlugin(pi: ExtensionAPI): void {
	createMemoryLayeredPlugin(pi);
}
