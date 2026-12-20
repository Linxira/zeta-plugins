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
	LAYER_SPECS,
	MEMORY_LAYERS,
	isMemoryLayer,
	type MemoryLayer,
} from "./src/model.ts";
import { resolveHostScopeAccess, type HostScopeAccess } from "./src/scopes.ts";
import { createMemoryStore, type StoreStatus } from "./src/store.ts";

export const PLUGIN_TOOLS = {
	status: "memory_layered_status",
	search: "memory_layered_search",
	remember: "memory_layered_remember",
	review: "memory_layered_review",
	promote: "memory_layered_promote",
} as const;

export const PLUGIN_COMMAND = "memory-layered";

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

export default function memoryLayeredPlugin(pi: ExtensionAPI): void {
	const Type = pi.typebox.Type;
	const store = createMemoryStore();

	pi.registerTool({
		name: PLUGIN_TOOLS.status,
		label: "Layered memory status",
		description:
			"Show visible layered-memory counts (L1 session summary, L2 core, L3 diary, L4 knowledge), review-due count, and the current host scope binding. Read-only.",
		approval: "read",
		parameters: Type.Object({}),
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			try {
				const { access, sessionId } = resolveToolContext(ctx);
				const status = store.status({
					scopes: access.read,
					audience: access.audience,
					...(sessionId !== undefined ? { sessionId } : {}),
				});
				return jsonResult({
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
				});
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
					...(sessionId !== undefined ? { sessionId } : {}),
					...(parsedLayers.layers !== undefined ? { layers: parsedLayers.layers } : {}),
					...(rawLimit !== undefined ? { limit: rawLimit } : {}),
				});
				const message = interpolate(
					translate(ctx, "tool.search.summary", "Found {count} memories."),
					{ count: hits.length },
				);
				return jsonResult({
					ok: true,
					count: hits.length,
					hits: hits.map(hit => ({
						score: hit.score,
						matchedTerms: hit.matchedTerms,
						record: hit.record,
					})),
					message,
				});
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
					...(layer === "L1" ? { sessionId: sessionId ?? "local-session" } : {}),
				});
				if (!result.ok) {
					return jsonResult({
						ok: false,
						reason: result.reason,
						message: translate(ctx, `reason.${result.reason}`, result.reason),
					});
				}
				const fallback =
					result.status === "added"
						? "Memory stored."
						: result.status === "updated"
							? "Memory updated."
							: "Duplicate memory ignored.";
				return jsonResult({
					ok: true,
					status: result.status,
					record: result.record,
					message: translate(ctx, `tool.remember.${result.status}`, fallback),
				});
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
					...(sessionId !== undefined ? { sessionId } : {}),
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
				return jsonResult({
					ok: true,
					count: items.length,
					items,
					message,
				});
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
				return jsonResult({
					ok: true,
					record: outcome.record,
					audit: outcome.audit,
					deduplicated: outcome.deduplicated,
					updated: outcome.updated,
					message: translate(ctx, "tool.promote.success", "Promoted one reviewed fact into the persona scope."),
				});
			} catch (error) {
				return jsonResult({ ok: false, reason: "invalid-request", message: errorMessage(error) });
			}
		},
	});

	pi.registerCommand(PLUGIN_COMMAND, {
		description:
			"Layered memory: status | search <q> | remember <L1-L4> <text> | review | promote <fact> | export | import <json> | prune | help",
		handler: async (args, ctx) => {
			const raw = typeof args === "string" ? args.trim() : "";
			const match = /^(\S+)\s*([\s\S]*)$/.exec(raw);
			const sub = (match?.[1] ?? "help").toLowerCase();
			const rest = (match?.[2] ?? "").trim();
			const helpText = translate(
				ctx,
				"command.help",
				"Usage: /memory-layered status | search <query> | remember <L1-L4> <text> | review | promote <fact> | export | import <json> | prune | help",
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
			if (sub === "status") {
				const status = store.status({
					scopes: access.read,
					audience: access.audience,
					...(sessionId !== undefined ? { sessionId } : {}),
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
					...(sessionId !== undefined ? { sessionId } : {}),
					limit: 10,
				});
				if (hits.length === 0) {
					ctx.ui.notify(translate(ctx, "command.search.empty", "No matching memories."), "info");
					return;
				}
				ctx.ui.notify(hits.map((hit, index) => formatRecordLine(index, hit.record)).join("\n"), "info");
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
					...(layer === "L1" ? { sessionId: sessionId ?? "local-session" } : {}),
				});
				if (!result.ok) {
					ctx.ui.notify(
						translate(ctx, `reason.${result.reason}`, `Memory rejected: ${result.reason}`),
						"warning",
					);
					return;
				}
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
					...(sessionId !== undefined ? { sessionId } : {}),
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
}
