/**
 * Persona Roleplay extension — human-like timing policy for group chat and
 * autonomous livestream personas. Decisions only: the plugin never generates
 * text, calls a model, reads files, or touches the network.
 */
import type { ExtensionAPI } from "@linxiraos/zeta";
import {
	MAX_BATCH_MESSAGES,
	PLUGIN_ID,
	ROLEPLAY_TRIGGERS,
	createRoleplayEngine,
	speakProbability,
	type AudienceMessage,
	type PersonaRoleplayConfig,
	type RoleplayDecision,
	type RoleplayEngine,
	type RoleplayEngineOptions,
	type RoleplayIngestResult,
	type RoleplayState,
	type RoleplayTrigger,
} from "./src/roleplay.ts";

export * from "./src/roleplay.ts";

export const STATUS_TOOL = "persona_roleplay_status";
export const DECIDE_TOOL = "persona_roleplay_decide";
export const COMMAND_NAME = "persona-roleplay";
export const PLUGIN_TOOLS = [STATUS_TOOL, DECIDE_TOOL] as const;

export type PersonaRoleplayHostConfig = RoleplayEngineOptions & Partial<PersonaRoleplayConfig>;

let hostConfig: PersonaRoleplayHostConfig = {};

/**
 * Host-only wiring for the default extension factory. Timing, probability,
 * cadence, drift, and segment limits can be configured here, never from tool
 * arguments or prompt text.
 */
export function configurePersonaRoleplay(config: PersonaRoleplayHostConfig = {}): void {
	if (!isPlainObject(config)) {
		hostConfig = {};
		return;
	}
	const patch = isPlainObject(config.config) ? { ...config.config } : config.config;
	hostConfig = { ...config, ...(patch !== undefined ? { config: patch } : {}) };
}

export function getPersonaRoleplayHostConfig(): PersonaRoleplayHostConfig {
	return {
		...hostConfig,
		...(isPlainObject(hostConfig.config) ? { config: { ...hostConfig.config } } : {}),
	};
}

// ============================================================================
// Host-facing helpers
// ============================================================================

interface PluginContextShape {
	t?: (key: string, fallback?: string) => string;
	ui?: { notify?: (message: string, level?: "info" | "warning" | "error") => void };
}

type Translator = (key: string, fallback?: string) => string;

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function translator(ctx: unknown): Translator {
	const source = (isPlainObject(ctx) ? ctx : {}) as PluginContextShape;
	if (typeof source.t === "function") {
		const translate = source.t;
		return (key, fallback) => translate.call(source, key, fallback);
	}
	return (key, fallback) => fallback ?? key;
}

function notify(ctx: unknown, message: string, level: "info" | "warning" | "error" = "info"): void {
	const source = (isPlainObject(ctx) ? ctx : {}) as PluginContextShape;
	try {
		source.ui?.notify?.(message, level);
	} catch {
		// UI notification is best-effort; the engine state already changed.
	}
}

function toolOk(details: unknown) {
	return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
}

function toolError(details: unknown) {
	return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details, isError: true };
}

function formatNumber(value: number): string {
	if (!Number.isFinite(value)) return "0";
	const rounded = Math.round(value * 100) / 100;
	return Object.is(rounded, -0) ? "0" : String(rounded);
}

function reasonText(decision: { reason: string }, t: Translator): string {
	return t(`reason.${decision.reason}`, decision.reason);
}

function formatMood(state: RoleplayState): string {
	return `v=${formatNumber(state.mood.valence)} e=${formatNumber(state.mood.energy)} a=${formatNumber(state.mood.affinity)}`;
}

function formatLast(state: RoleplayState, t: Translator): string {
	if (!state.lastDecision) return t("label.none", "none");
	return `${state.lastDecision.action} (${reasonText(state.lastDecision, t)})`;
}

function formatStatus(state: RoleplayState, t: Translator): string {
	return t(
		"command.status",
		"Roleplay: {mode}/{cadence} | speak odds: {probability} | debt: {debt} | rounds: {rounds}/{allowance} | pending: {pending} | mood: {mood} | last: {last}",
	)
		.replace("{mode}", state.mode)
		.replace("{cadence}", state.config.cadence)
		.replace("{probability}", formatNumber(speakProbability(state.config.frequency)))
		.replace("{debt}", String(state.debt))
		.replace("{rounds}", String(state.rounds.used))
		.replace("{allowance}", String(state.rounds.allowance))
		.replace("{pending}", String(state.pending.count))
		.replace("{mood}", formatMood(state))
		.replace("{last}", formatLast(state, t));
}

function formatDecision(decision: RoleplayDecision, t: Translator): string {
	const quote = decision.quote.quote ? t("label.yes", "yes") : t("label.no", "no");
	return t(
		"command.decision",
		"Decision: {action} ({reason}) | delay: {delay}ms | p: {probability} | debt: {debt} | rounds: {rounds}/{allowance} | segments: {segments} | quote: {quote}",
	)
		.replace("{action}", decision.action)
		.replace("{reason}", reasonText(decision, t))
		.replace("{delay}", String(decision.delayMs))
		.replace("{probability}", formatNumber(decision.probability))
		.replace("{debt}", String(decision.debtAfter))
		.replace("{rounds}", String(decision.roundsUsed))
		.replace("{allowance}", String(decision.allowance))
		.replace("{segments}", String(decision.style.segments))
		.replace("{quote}", quote);
}

function blockedCapabilities(t: Translator) {
	return [
		{
			id: "host_config",
			modelControlled: false as const,
			status: "blocked" as const,
			reason: t("blocked.host_config", "Timing and probability configuration is Host-only."),
		},
		{
			id: "network",
			modelControlled: false as const,
			status: "blocked" as const,
			reason: t("blocked.network", "No network calls."),
		},
		{
			id: "filesystem",
			modelControlled: false as const,
			status: "blocked" as const,
			reason: t("blocked.filesystem", "No runtime filesystem access."),
		},
		{
			id: "model_calls",
			modelControlled: false as const,
			status: "blocked" as const,
			reason: t("blocked.model_calls", "No text generation or model calls."),
		},
	];
}

// ============================================================================
// Host-only argument guard
// ============================================================================

const HOST_ONLY_KEYS: Record<string, true> = {
	config: true,
	hostconfig: true,
	frequency: true,
	mode: true,
	cadence: true,
	driftlevel: true,
	anchorpolicy: true,
	reactionstyle: true,
	quotefrequency: true,
	maxsegments: true,
	botname: true,
	roundwindowms: true,
	allowance: true,
	debt: true,
	rounds: true,
	rng: true,
	now: true,
	grants: true,
	grant: true,
};

function normalizedKey(key: string): string {
	return key.toLowerCase().replace(/[_-]/g, "");
}

function findHostOnlyField(
	value: unknown,
	path: string,
	seen: Set<object>,
	depth: number,
): { path: string; key: string } | null {
	if (depth > 4 || value === null || typeof value !== "object") return null;
	if (seen.has(value)) return null;
	seen.add(value);
	if (Array.isArray(value)) {
		for (let index = 0; index < value.length; index += 1) {
			const hit = findHostOnlyField(value[index], `${path}[${index}]`, seen, depth + 1);
			if (hit) return hit;
		}
		return null;
	}
	for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
		if (HOST_ONLY_KEYS[normalizedKey(key)] === true) return { path: `${path}.${key}`, key };
		const hit = findHostOnlyField(child, `${path}.${key}`, seen, depth + 1);
		if (hit) return hit;
	}
	return null;
}

function forbiddenCheck(params: unknown, t: Translator) {
	const hit = findHostOnlyField(params, "params", new Set(), 0);
	if (!hit) return null;
	return toolError({
		ok: false,
		code: "permission_denied",
		field: hit.path,
		message: t("error.permission_denied", "The request touches Host-only configuration."),
	});
}

// ============================================================================
// Tool batch normalization
// ============================================================================

const INVALID_INPUT_FALLBACK = "Provide message text or a non-empty messages batch.";
const INVALID_MESSAGES_FALLBACK = "Each messages entry needs a non-empty string id and text.";
const BATCH_TOO_LARGE_FALLBACK = "At most {limit} messages can be decided at once; received {count}.";

interface InvalidToolBatchEntry {
	index: number;
	field: "entry" | "id" | "text";
}

/**
 * Validate the model-facing batch shape. This guard exists so a malformed batch
 * fails the whole call before any mutation; the engine still owns dedupe,
 * per-message char caps, and pending-batch caps.
 */
function normalizeToolBatch(value: readonly unknown[]): {
	messages: AudienceMessage[];
	invalid: InvalidToolBatchEntry[];
} {
	const messages: AudienceMessage[] = [];
	const invalid: InvalidToolBatchEntry[] = [];
	for (let index = 0; index < value.length; index += 1) {
		const raw = value[index];
		if (!isPlainObject(raw)) {
			invalid.push({ index, field: "entry" });
			continue;
		}
		const id = typeof raw.id === "string" && raw.id.trim().length > 0 ? raw.id.trim() : null;
		if (id === null) {
			invalid.push({ index, field: "id" });
			continue;
		}
		const text = typeof raw.text === "string" ? raw.text : null;
		if (text === null || text.trim().length === 0) {
			invalid.push({ index, field: "text" });
			continue;
		}
		messages.push({
			id,
			text,
			...(typeof raw.at === "number" && Number.isFinite(raw.at) ? { at: Math.max(0, raw.at) } : {}),
			...(typeof raw.userName === "string" && raw.userName.trim().length > 0
				? { userName: raw.userName.trim() }
				: {}),
			mentionsBot: raw.mentionsBot === true,
			replyToBot: raw.replyToBot === true,
		});
	}
	return { messages, invalid };
}

function invalidInputError(t: Translator) {
	return toolError({
		ok: false,
		code: "invalid_input",
		message: t("error.invalid_input", INVALID_INPUT_FALLBACK),
	});
}

function invalidMessagesError(t: Translator, invalid?: InvalidToolBatchEntry[]) {
	return toolError({
		ok: false,
		code: "invalid_messages",
		message: t("error.invalid_messages", INVALID_MESSAGES_FALLBACK),
		...(invalid !== undefined ? { invalid } : {}),
	});
}

function batchTooLargeError(t: Translator, count: number) {
	return toolError({
		ok: false,
		code: "batch_too_large",
		message: t("error.batch_too_large", BATCH_TOO_LARGE_FALLBACK)
			.replace("{limit}", String(MAX_BATCH_MESSAGES))
			.replace("{count}", String(count)),
		limit: MAX_BATCH_MESSAGES,
		count,
	});
}

// ============================================================================
// Extension
// ============================================================================

/**
 * Extension factory. Registers:
 * - `persona_roleplay_status` (read): current state, config and blocked capabilities
 * - `persona_roleplay_decide` (write): ingest text and/or a message batch, then return a speak/wait/silent decision
 * - `/persona-roleplay` (status/decide/reset/help)
 *
 * Returns the engine so the Host can drive silent checks and timed waits.
 */
export function createPersonaRoleplayExtension(
	pi: ExtensionAPI,
	options: PersonaRoleplayHostConfig = {},
): RoleplayEngine {
	const useHostConfig = Object.keys(options).length === 0;
	const engine = createRoleplayEngine(useHostConfig ? hostConfig : options);
	let messageSeq = 0;

	const Type = pi.typebox.Type;

	pi.registerTool({
		name: STATUS_TOOL,
		label: "Persona roleplay status",
		description:
			"Read the persona-roleplay timing policy state: config, pending batch, debt, planner allowance, mood, predicted next arrival, and last decision. Read-only; config is Host-only and cannot be changed through this tool.",
		approval: "read",
		parameters: Type.Object({}),
		async execute(_toolCallId, rawParams, _signal, _onUpdate, rawCtx) {
			const ctx = rawCtx;
			const t = translator(ctx);
			const forbidden = forbiddenCheck(rawParams, t);
			if (forbidden) return forbidden;
			const state = engine.getState();
			return toolOk({
				ok: true,
				plugin: PLUGIN_ID,
				state,
				lastDecision: state.lastDecision,
				capabilities: {
					textGeneration: false,
					modelCalls: false,
					network: false,
					filesystem: false,
					hostOnlyConfig: true,
				},
				blockedCapabilities: blockedCapabilities(t),
			});
		},
	});

	pi.registerTool({
		name: DECIDE_TOOL,
		label: "Persona roleplay decide",
		description:
			"Submit one chat message (text) and/or a batch of messages (messages) and return a speak/wait/silent timing decision. When both are supplied, messages are ingested first and text is appended as one more message. Supports triggers messages, silent_check, timed_wait, and mention. Per-entry mentionsBot/replyToBot and top-level mention/replyToBot bypass debounce and the probability gate. Host-only config fields are rejected; this plugin never generates text or calls a model.",
		approval: "write",
		parameters: Type.Object({
			text: Type.Optional(
				Type.String({
					description:
						"Single message text (1-2000 characters; longer text is capped by the engine). Optional when messages is provided; with both, messages are processed first and this text is appended.",
				}),
			),
			messages: Type.Optional(
				Type.Array(
					Type.Object({
						id: Type.String({ description: "Stable message id used for dedupe (non-empty)" }),
						text: Type.String({
							description: "Message text (1-2000 characters; longer text is capped by the engine)",
						}),
						at: Type.Optional(
							Type.Number({
								description:
									"Arrival timestamp in epoch milliseconds; defaults to the engine clock and is never future-dated",
							}),
						),
						userName: Type.Optional(Type.String({ description: "Display name of the sender" })),
						mentionsBot: Type.Optional(
							Type.Boolean({ description: "Mark this entry as a direct mention of the persona" }),
						),
						replyToBot: Type.Optional(
							Type.Boolean({ description: "Mark this entry as a reply to the persona" }),
						),
					}),
					{
						description: `Batch of up to ${MAX_BATCH_MESSAGES} messages, ingested in order before an optional trailing text`,
					},
				),
			),
			trigger: Type.Optional(
				Type.String({ description: `Trigger: ${ROLEPLAY_TRIGGERS.join(" | ")} (default messages)` }),
			),
			mention: Type.Optional(
				Type.Boolean({
					description:
						"Mark the single text as a direct mention of the persona; when text is omitted, the last batch entry is marked",
				}),
			),
			replyToBot: Type.Optional(
				Type.Boolean({
					description:
						"Mark the single text as a reply to the persona; when text is omitted, the last batch entry is marked",
				}),
			),
		}),
		async execute(_toolCallId, rawParams, _signal, _onUpdate, rawCtx) {
			const ctx = rawCtx;
			const t = translator(ctx);
			const forbidden = forbiddenCheck(rawParams, t);
			if (forbidden) return forbidden;
			const params = isPlainObject(rawParams) ? rawParams : {};

			if (params.text !== undefined && params.text !== null && typeof params.text !== "string") {
				return invalidInputError(t);
			}
			const text = typeof params.text === "string" ? params.text : "";
			const hasText = text.trim().length > 0;

			let messages: AudienceMessage[] = [];
			if (params.messages !== undefined && params.messages !== null) {
				if (!Array.isArray(params.messages)) return invalidMessagesError(t);
				const total = params.messages.length + (hasText ? 1 : 0);
				if (total > MAX_BATCH_MESSAGES) return batchTooLargeError(t, total);
				if (params.messages.length === 0 && !hasText) return invalidInputError(t);
				const normalized = normalizeToolBatch(params.messages);
				if (normalized.invalid.length > 0) {
					return invalidMessagesError(t, normalized.invalid.slice(0, 8));
				}
				messages = normalized.messages;
			} else if (!hasText) {
				return invalidInputError(t);
			}

			const triggerRaw = params.trigger === undefined ? "messages" : params.trigger;
			if (typeof triggerRaw !== "string") {
				return toolError({
					ok: false,
					code: "invalid_trigger",
					message: t("error.invalid_trigger", 'Unknown roleplay trigger "{trigger}".').replace(
						"{trigger}",
						String(triggerRaw),
					),
				});
			}
			const triggerName = triggerRaw.trim().toLowerCase().replace(/-/g, "_");
			if (!(ROLEPLAY_TRIGGERS as readonly string[]).includes(triggerName)) {
				return toolError({
					ok: false,
					code: "invalid_trigger",
					message: t("error.invalid_trigger", 'Unknown roleplay trigger "{trigger}".').replace(
						"{trigger}",
						triggerName,
					),
				});
			}

			const mentionFlag = params.mention === true;
			const replyFlag = params.replyToBot === true;
			if (!hasText && messages.length > 0 && (mentionFlag || replyFlag)) {
				const last = messages[messages.length - 1];
				if (last) {
					messages[messages.length - 1] = {
						...last,
						mentionsBot: last.mentionsBot === true || mentionFlag,
						replyToBot: last.replyToBot === true || replyFlag,
					};
				}
			}

			const ingested = { accepted: 0, duplicates: 0, invalid: 0, dropped: 0 };
			const merge = (result: RoleplayIngestResult): void => {
				ingested.accepted += result.accepted;
				ingested.duplicates += result.duplicates;
				ingested.invalid += result.invalid;
				ingested.dropped += result.dropped;
			};
			if (messages.length > 0) merge(engine.ingest(messages));
			if (hasText) {
				merge(
					engine.ingest({
						id: `tool-${++messageSeq}`,
						text,
						userName: "host",
						mentionsBot: mentionFlag,
						replyToBot: replyFlag,
					}),
				);
			}

			const decision = engine.decide({ trigger: triggerName as RoleplayTrigger });
			if (!decision.valid) {
				return toolError({
					ok: false,
					code: "invalid_input",
					message: t("error.invalid_decision", "The roleplay input was malformed."),
					decision,
				});
			}
			return toolOk({
				ok: true,
				decision,
				state: engine.getState(),
				ingested,
				message: formatDecision(decision, t),
			});
		},
	});

	pi.registerCommand(COMMAND_NAME, {
		description:
			"Inspect or drive persona-roleplay: status | decide <text> | reset | help. Decisions only; no text generation or model calls.",
		handler: async (rawArgs, rawCtx) => {
			const ctx = rawCtx;
			const t = translator(ctx);
			const text = typeof rawArgs === "string" ? rawArgs.trim() : "";
			const tokens = text.length > 0 ? text.split(/\s+/) : [];
			const subcommand = (tokens[0] ?? "status").toLowerCase();

			if (!text || subcommand === "status") {
				notify(ctx, formatStatus(engine.getState(), t));
				return;
			}
			if (subcommand === "help") {
				notify(ctx, t("command.help", "Usage: /persona-roleplay [status|decide <text>|reset|help]"));
				return;
			}
			if (subcommand === "reset") {
				engine.reset();
				notify(ctx, t("command.reset", "Roleplay state reset."));
				return;
			}
			if (subcommand === "decide") {
				const body = tokens.slice(1).join(" ").trim();
				if (body.length === 0) {
					notify(ctx, t("command.decideUsage", "Usage: /persona-roleplay decide <text>"), "warning");
					return;
				}
				engine.ingest({ id: `command-${++messageSeq}`, text: body, userName: "user" });
				const decision = engine.decide({ trigger: "messages" });
				if (!decision.valid) {
					notify(
						ctx,
						t("command.rejected", "persona-roleplay rejected ({code}): {message}")
							.replace("{code}", decision.reason)
							.replace("{message}", t("error.invalid_decision", "The roleplay input was malformed.")),
						"warning",
					);
					return;
				}
				notify(ctx, formatDecision(decision, t));
				return;
			}
			notify(
				ctx,
				t("command.unknown", 'Unknown /persona-roleplay command "{action}".').replace("{action}", subcommand),
				"warning",
			);
		},
	});

	return engine;
}

export default function personaRoleplayPlugin(pi: ExtensionAPI): void {
	createPersonaRoleplayExtension(pi);
}
