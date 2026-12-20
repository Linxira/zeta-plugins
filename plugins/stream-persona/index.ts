/**
 * Stream Persona extension — stream session planning/status, audience
 * reaction decisions, and explicit optional adapter composition for Zeta.
 *
 * The pure state machine lives under `src/`; this file only adapts it to the
 * Host extension API (three tools + one slash command) and wires the explicit
 * Host-configured adapters/grants. Credentials, stream keys, monetization and
 * platform publishing are never model-controlled and are rejected by field.
 */
import type { ExtensionAPI } from "@linxiraos/zeta";
import {
	dispatchReaction,
	normalizeGrants,
	recallFromAdapter,
	stopVoice,
	getAdapterStatus,
	isAdapterAvailable,
	type AdapterStatusEntry,
	type DispatchSummary,
	type StopDispatchResult,
	type StreamAdapters,
} from "./src/adapters.ts";
import { StreamDirector, type StreamDirectorOptions } from "./src/director.ts";
import { normalizeAudienceEvent } from "./src/moderation.ts";
import { BLOCKED_CAPABILITIES, findForbiddenField } from "./src/policy.ts";
import type { MemoryRecallHook, RecallSummary } from "./src/recall.ts";
import { cleanInline, isPlainObject, truncate } from "./src/text.ts";
import {
	AVATAR_EXPRESSIONS,
	AVATAR_MOTIONS,
	CUE_KINDS,
	MAX_VOICE_TEXT_LENGTH,
	PLUGIN_ID,
	type AudienceDecision,
	type DirectorResult,
	type DirectorStatus,
	type ModerationHook,
	type ModerationPolicy,
	type PersonaProfile,
	type StreamGrantMap,
	type StreamGrantSource,
	type StreamLimits,
} from "./src/types.ts";

export * from "./src/types.ts";
export * from "./src/text.ts";
export * from "./src/recall.ts";
export * from "./src/policy.ts";
export * from "./src/cues.ts";
export * from "./src/moderation.ts";
export * from "./src/rules.ts";
export * from "./src/director.ts";
export * from "./src/adapters.ts";

export const STATUS_TOOL = "stream_persona_status";
export const PLAN_TOOL = "stream_persona_plan";
export const AUDIENCE_TOOL = "stream_persona_audience";
export const COMMAND_NAME = "stream-persona";

export const PLAN_ACTIONS = [
	"plan",
	"start",
	"pause",
	"resume",
	"stop",
	"safe_mode",
	"exit_safe_mode",
	"next_segment",
] as const;

export interface StreamPersonaHostConfig {
	/** Optional Host-implemented adapter boundary. Never supplied by tool args or prompt text. */
	adapters?: StreamAdapters;
	/** Explicit Host grants; never granted from tool arguments, event content, or prompt text. */
	grants?: StreamGrantSource;
	moderation?: Partial<ModerationPolicy>;
	moderationHook?: ModerationHook;
	limits?: Partial<StreamLimits>;
	persona?: Partial<PersonaProfile>;
	now?: () => number;
}

let hostConfig: StreamPersonaHostConfig = {};

/** Host-only wiring for the default extension factory. */
export function configureStreamPersona(config: StreamPersonaHostConfig = {}): void {
	hostConfig = { ...config };
}

export function getStreamPersonaHostConfig(): StreamPersonaHostConfig {
	return { ...hostConfig };
}

interface PluginContextShape {
	t?: (key: string, fallback?: string) => string;
	ui?: { notify?: (message: string, level?: "info" | "warning" | "error") => void };
}

type Translator = (key: string, fallback?: string) => string;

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
		// UI notification is best-effort; state transitions already happened.
	}
}

function toolOk(details: unknown) {
	return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
}

function toolError(details: unknown) {
	return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details, isError: true };
}

function blockedCapabilities(t: Translator) {
	return BLOCKED_CAPABILITIES.map(capability => ({
		id: capability.id,
		modelControlled: false as const,
		status: "blocked" as const,
		reason: t(capability.reasonKey, capability.fallback),
	}));
}

export interface AdapterEntryView extends AdapterStatusEntry {
	reasonText: string;
}

function adapterEntries(adapters: StreamAdapters, grants: StreamGrantMap, t: Translator): AdapterEntryView[] {
	return getAdapterStatus(adapters, grants).map(entry => ({
		...entry,
		reasonText: t(`adapter.${entry.reason}`, entry.reason),
	}));
}

function forbiddenCheck(params: unknown, t: Translator) {
	const hit = findForbiddenField(params, "params");
	if (!hit) return null;
	const message = t(`blocked.${hit.category}`, `Field "${hit.path}" is Host-controlled and not accepted.`);
	return toolError({
		ok: false,
		code: "permission_denied",
		category: hit.category,
		field: hit.path,
		message,
	});
}

function failureResult(result: DirectorResult, t: Translator) {
	const code = result.code ?? "invalid_state";
	const message = t(`error.${code}`, result.message ?? code);
	return toolError({ ok: false, code, message, status: result.status });
}

function planMessage(action: string, status: DirectorStatus, t: Translator): string {
	switch (action) {
		case "plan":
			return t("message.planSaved", "Stream plan saved.");
		case "start":
			return t("message.started", "Stream started.");
		case "pause":
			return t("message.paused", "Stream paused.");
		case "resume":
			return t("message.resumed", "Stream resumed.");
		case "stop":
			return t("message.stopped", "Stream stopped.");
		case "safe_mode":
			return t("message.safeModeOn", "Safe mode enabled: {reason}").replace(
				"{reason}",
				status.safeMode.reason ?? "operator_requested",
			);
		case "exit_safe_mode":
			return t("message.safeModeOff", "Safe mode cleared; stream is paused.");
		case "next_segment":
			return status.plan.currentSegment
				? t("message.nextSegment", "Next segment: {segment}").replace("{segment}", status.plan.currentSegment.title)
				: t("message.allSegmentsDone", "All planned segments are complete.");
		default:
			return "";
	}
}

function formatStatusLine(status: DirectorStatus, adapters: AdapterEntryView[], t: Translator): string {
	const segment = status.plan.currentSegment?.title ?? t("label.none", "none");
	const available = `${adapters.filter(entry => entry.available).length}/${adapters.length}`;
	const safe = status.safeMode.active
		? `${t("label.safeOn", "on")} (${status.safeMode.reason ?? t("label.none", "none")})`
		: t("label.safeOff", "off");
	return t(
		"command.status",
		"Stream: {state} | goal: {goal} | segment: {segment} | adapters: {adapters} available | safe mode: {safe}",
	)
		.replace("{state}", t(`state.${status.status}`, status.status))
		.replace("{goal}", status.goal || t("label.none", "none"))
		.replace("{segment}", segment)
		.replace("{adapters}", available)
		.replace("{safe}", safe);
}

function formatDecisionLine(decision: AudienceDecision, dispatch: DispatchSummary, t: Translator): string {
	const cues =
		decision.cues
			.map(cue =>
				cue.kind === "avatar"
					? `${cue.expression ?? ""}${cue.expression && cue.motion ? "+" : ""}${cue.motion ?? ""}`
					: `voice:${truncate(cue.text, 24)}`,
			)
			.join(", ") || t("label.none", "none");
	const dispatched =
		dispatch.results.length === 0
			? t("label.none", "none")
			: dispatch.results
					.map(result => {
						const outcome = result.ok ? (result.skipped ?? "ok") : "error";
						return `${result.adapter}:${result.cueKind}:${outcome}`;
					})
					.join(", ");
	return t(
		"command.decision",
		"Audience decision: {action} ({reason}) | rule: {rule} | cues: {cues} | dispatched: {dispatched}",
	)
		.replace("{action}", decision.action)
		.replace("{reason}", decision.reason)
		.replace("{rule}", decision.ruleId ?? t("label.none", "none"))
		.replace("{cues}", cues)
		.replace("{dispatched}", dispatched);
}

/**
 * Extension factory. Registers:
 * - `stream_persona_status` (read-only status, adapters, blocked capabilities, whitelist)
 * - `stream_persona_plan` (write: plan/goal/segments/persona + lifecycle control)
 * - `stream_persona_audience` (write: audience-interaction decision + gated dispatch)
 * - `/stream-persona` (status/plan/control/manual audience event)
 */
export function createStreamPersonaExtension(
	pi: ExtensionAPI,
	options: StreamPersonaHostConfig = {},
): { director: StreamDirector } {
	const useHostConfig = Object.keys(options).length === 0;
	const currentConfig = (): StreamPersonaHostConfig => (useHostConfig ? hostConfig : options);
	const initial = currentConfig();
	const directorOptions: StreamDirectorOptions = {
		now: () => (currentConfig().now ?? Date.now)(),
		persona: initial.persona,
		moderation: initial.moderation,
		moderationHook: initial.moderationHook,
		limits: initial.limits,
	};
	const director = new StreamDirector(directorOptions);
	const adaptersNow = (): StreamAdapters => currentConfig().adapters ?? {};
	const grantsNow = (): StreamGrantMap => normalizeGrants(currentConfig().grants);

	const Type = pi.typebox.Type;

	pi.registerTool({
		name: STATUS_TOOL,
		label: "Stream persona status",
		description:
			"Inspect the stream director state (lifecycle, goal, segments, persona, safe mode, budgets, counters), optional adapter availability/grants (voice-realtime, companion, memory-layered, bilibili-live), action cue whitelist, and read-only blocked capabilities (monetization, stream keys, account credentials, platform publishing). Read-only.",
		approval: "read",
		parameters: Type.Object({}),
		async execute(_toolCallId, rawParams, _signal, _onUpdate, rawCtx) {
			const ctx = rawCtx;
			const t = translator(ctx);
			const forbidden = forbiddenCheck(rawParams, t);
			if (forbidden) return forbidden;
			const adapters = adaptersNow();
			const grants = grantsNow();
			const details = {
				ok: true,
				plugin: PLUGIN_ID,
				state: director.getStatus(),
				adapters: adapterEntries(adapters, grants, t),
				grants,
				blockedCapabilities: blockedCapabilities(t),
				actionWhitelist: {
					kinds: [...CUE_KINDS],
					expressions: [...AVATAR_EXPRESSIONS],
					motions: [...AVATAR_MOTIONS],
					maxVoiceTextLength: MAX_VOICE_TEXT_LENGTH,
				},
			};
			return toolOk(details);
		},
	});

	pi.registerTool({
		name: PLAN_TOOL,
		label: "Stream persona plan",
		description:
			"Plan or control a stream session. Actions: plan (set goal, segment list, and/or persona), start, pause, resume, stop, safe_mode (optional reason), exit_safe_mode, next_segment. Plan changes are refused while live or in safe mode. Host-controlled credentials, stream keys, payments/pricing, publishing, and grant fields are rejected.",
		approval: "write",
		parameters: Type.Object({
			action: Type.String({ description: `Action: ${PLAN_ACTIONS.join(" | ")}` }),
			goal: Type.Optional(Type.String({ description: "Stream goal for plan (1-200 characters)" })),
			segments: Type.Optional(
				Type.Any({
					description: "Segment list for plan: [{ id?, title, goal?, durationMinutes? }]",
				}),
			),
			persona: Type.Optional(
				Type.Any({ description: "Persona update for plan: { name?, tone?, boundaries? }" }),
			),
			reason: Type.Optional(Type.String({ description: "Optional reason recorded when entering safe_mode" })),
		}),
		async execute(_toolCallId, rawParams, _signal, _onUpdate, rawCtx) {
			const ctx = rawCtx;
			const t = translator(ctx);
			const params = isPlainObject(rawParams) ? rawParams : {};
			const forbidden = forbiddenCheck(params, t);
			if (forbidden) return forbidden;
			const requestedAction =
				typeof params.action === "string" ? params.action.trim().toLowerCase().replace(/-/g, "_") : "";
			const actionRaw = requestedAction === "next" ? "next_segment" : requestedAction;
			if (!actionRaw) {
				return toolError({
					ok: false,
					code: "invalid_action",
					message: t("error.invalid_action", "Missing or invalid stream-persona action."),
					status: director.getStatus(),
				});
			}

			if (actionRaw === "plan") {
				if (params.goal === undefined && params.segments === undefined && params.persona === undefined) {
					return toolError({
						ok: false,
						code: "empty_plan",
						message: t("error.empty_plan", "Provide a goal, segments, or persona to update the stream plan."),
						status: director.getStatus(),
					});
				}
				const adapters = adaptersNow();
				const query =
					typeof params.goal === "string" && cleanInline(params.goal)
						? cleanInline(params.goal)
						: director.getStatus().goal;
				const recall: RecallSummary = await recallFromAdapter(adapters.memory, query);
				const result = director.plan({
					...(params.goal !== undefined ? { goal: params.goal } : {}),
					...(params.segments !== undefined ? { segments: params.segments } : {}),
					...(params.persona !== undefined ? { persona: params.persona } : {}),
					memoryHook: () => recall,
				});
				if (!result.ok) return failureResult(result, t);
				const details = {
					ok: true,
					action: "plan",
					message: planMessage("plan", result.status, t),
					status: result.status,
					recall: result.recall,
				};
				return toolOk(details);
			}

			let result: DirectorResult;
			let stopResult: StopDispatchResult | undefined;
			switch (actionRaw) {
				case "start":
					result = director.start();
					break;
				case "pause":
					result = director.pause();
					if (result.ok) stopResult = await stopVoice(adaptersNow());
					break;
				case "resume":
					result = director.resume();
					break;
				case "stop":
					result = director.stop();
					stopResult = await stopVoice(adaptersNow());
					break;
				case "safe_mode":
					result = director.enterSafeMode(params.reason);
					if (result.ok) stopResult = await stopVoice(adaptersNow());
					break;
				case "exit_safe_mode":
					result = director.exitSafeMode();
					break;
				case "next_segment":
					result = director.nextSegment();
					break;
				default:
					return toolError({
						ok: false,
						code: "unknown_action",
						message: t("error.unknown_action", 'Unknown stream-persona action "{action}".').replace(
							"{action}",
							actionRaw,
						),
						status: director.getStatus(),
					});
			}
			if (!result.ok) return failureResult(result, t);
			const details = {
				ok: true,
				action: actionRaw,
				message: planMessage(actionRaw, result.status, t),
				status: result.status,
				...(stopResult ? { dispatch: stopResult } : {}),
			};
			return toolOk(details);
		},
	});

	pi.registerTool({
		name: AUDIENCE_TOOL,
		label: "Stream persona audience decision",
		description:
			"Decide how the stream persona reacts to one audience event (danmaku, super_chat, gift, member, room_status). Validates and moderates the event, applies reaction rules, cooldowns, per-minute/per-session budgets, safe-mode and live gates, returns whitelisted avatar/voice cues, optionally recalls memory context, and optionally dispatches through Host-configured adapters when explicit Host grants are present. Malformed events return a structured invalid decision; credential/payment fields are rejected.",
		approval: "write",
		parameters: Type.Object({
			event: Type.Any({
				description:
					"Audience event { id?, kind, user: { id?, name? } | string, content?, timestamp?, meta? }",
			}),
			memoryQuery: Type.Optional(
				Type.String({ description: "Optional recall query; defaults to viewer + content" }),
			),
		}),
		async execute(_toolCallId, rawParams, _signal, _onUpdate, rawCtx) {
			const ctx = rawCtx;
			const t = translator(ctx);
			const params = isPlainObject(rawParams) ? rawParams : {};
			const forbidden = forbiddenCheck(params, t);
			if (forbidden) return forbidden;
			const adapters = adaptersNow();
			const grants = grantsNow();
			const entries = getAdapterStatus(adapters, grants);
			const eventRaw = params.event;

			let memoryHook: MemoryRecallHook | undefined;
			let memoryQuery: string | undefined;
			if (director.getStatus().status === "live") {
				const preview = normalizeAudienceEvent(eventRaw, { now: Date.now() });
				if (preview.ok) {
					memoryQuery =
						typeof params.memoryQuery === "string"
							? params.memoryQuery
							: `${preview.event.user.name}: ${preview.event.content}`;
					const recall = await recallFromAdapter(adapters.memory, memoryQuery);
					memoryHook = () => recall;
				}
			}

			const canOutbound = entries.some(entry => entry.id === "live" && entry.available);
			const decision = director.ingestAudienceEvent(eventRaw, {
				...(memoryHook ? { memoryHook } : {}),
				...(memoryQuery !== undefined ? { memoryQuery } : {}),
				outbound: canOutbound,
			});

			if (decision.action === "invalid") {
				const message = t("error.invalid_event", "Invalid audience event ({reason}).").replace(
					"{reason}",
					decision.reason,
				);
				return toolError({
					ok: false,
					code: "invalid_event",
					reason: decision.reason,
					message,
					decision,
				});
			}

			const dispatch: DispatchSummary =
				decision.action === "react"
					? await dispatchReaction(adapters, grants, decision, director.getStatus().persona)
					: { results: [] };
			return toolOk({ ok: true, decision, dispatch });
		},
	});

	pi.registerCommand(COMMAND_NAME, {
		description:
			"Inspect or control stream-persona: status | plan <goal> | start | pause | resume | stop | safe-mode | exit-safe-mode | next | audience <kind> <user> <content>",
		handler: async (rawArgs, rawCtx) => {
			const ctx = rawCtx;
			const t = translator(ctx);
			const text = typeof rawArgs === "string" ? rawArgs.trim() : "";
			const tokens = text.length > 0 ? text.split(/\s+/) : [];
			const requestedSub = (tokens[0] ?? "status").toLowerCase().replace(/-/g, "_");
			const subRaw = requestedSub === "next" ? "next_segment" : requestedSub;
			const rest = tokens.slice(1);
			const adapters = adaptersNow();
			const grants = grantsNow();

			const notifyRejected = (result: DirectorResult): void => {
				const code = result.code ?? "invalid_state";
				const message = t(`error.${code}`, result.message ?? code);
				notify(
					ctx,
					t("command.rejected", "stream-persona rejected ({code}): {message}")
						.replace("{code}", code)
						.replace("{message}", message),
					"warning",
				);
			};

			if (subRaw === "help") {
				notify(ctx, t("command.usage", "Usage: /stream-persona [status|plan <goal>|...]"));
				return;
			}
			if (subRaw === "status") {
				const entries = adapterEntries(adapters, grants, t);
				notify(ctx, formatStatusLine(director.getStatus(), entries, t));
				return;
			}
			if (subRaw === "plan") {
				const goal = rest.join(" ").trim();
				if (!goal) {
					notify(ctx, t("command.goalMissing", "Usage: /stream-persona plan <goal>"), "warning");
					return;
				}
				const recall = await recallFromAdapter(adapters.memory, goal);
				const result = director.plan({ goal, memoryHook: () => recall });
				if (!result.ok) {
					notifyRejected(result);
					return;
				}
				notify(ctx, planMessage("plan", result.status, t));
				return;
			}
			if (subRaw === "audience") {
				const kind = rest[0];
				const user = rest[1];
				const content = rest.slice(2).join(" ");
				if (!kind || !user) {
					notify(ctx, t("command.audienceUsage", "Usage: /stream-persona audience <kind> <user> <content>"), "warning");
					return;
				}
				const rawEvent = { kind, user: { name: user }, content };
				let decision: AudienceDecision;
				if (director.getStatus().status === "live") {
					const preview = normalizeAudienceEvent(rawEvent, { now: Date.now() });
					if (preview.ok) {
						const query = `${preview.event.user.name}: ${preview.event.content}`;
						const recall = await recallFromAdapter(adapters.memory, query);
						decision = director.ingestAudienceEvent(rawEvent, {
							memoryHook: () => recall,
							memoryQuery: query,
							outbound: isAdapterAvailable(adapters, grants, "live"),
						});
					} else {
						decision = director.ingestAudienceEvent(rawEvent, { outbound: false });
					}
				} else {
					decision = director.ingestAudienceEvent(rawEvent, { outbound: false });
				}
				const dispatch =
					decision.action === "react"
						? await dispatchReaction(adapters, grants, decision, director.getStatus().persona)
						: { results: [] };
				notify(
					ctx,
					formatDecisionLine(decision, dispatch, t),
					decision.action === "react" ? "info" : "warning",
				);
				return;
			}

			let result: DirectorResult;
			switch (subRaw) {
				case "start":
					result = director.start();
					break;
				case "pause":
					result = director.pause();
					if (result.ok) await stopVoice(adapters);
					break;
				case "resume":
					result = director.resume();
					break;
				case "stop":
					result = director.stop();
					await stopVoice(adapters);
					break;
				case "safe_mode": {
					const reason = rest.join(" ").trim();
					result = director.enterSafeMode(reason || undefined);
					if (result.ok) await stopVoice(adapters);
					break;
				}
				case "exit_safe_mode":
					result = director.exitSafeMode();
					break;
				case "next_segment":
					result = director.nextSegment();
					break;
				default:
					notify(
						ctx,
						t("command.unknown", 'Unknown stream-persona command "{action}".').replace("{action}", requestedSub),
						"warning",
					);
					notify(ctx, t("command.usage", "Usage: /stream-persona [status|plan <goal>|...]"));
					return;
			}
			if (!result.ok) {
				notifyRejected(result);
				return;
			}
			notify(ctx, planMessage(subRaw, result.status, t));
		},
	});

	return { director };
}

export default function streamPersonaPlugin(pi: ExtensionAPI): void {
	createStreamPersonaExtension(pi);
}
