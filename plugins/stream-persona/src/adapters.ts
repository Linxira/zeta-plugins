/**
 * Explicit adapter interfaces for optional sibling capabilities. Adapters are
 * supplied only by the Host (never by tool arguments or prompt text) and every
 * dispatch degrades to a structured skip/error instead of throwing.
 */
import { normalizeRecallItems, normalizeRecallQuery, recallItemCandidates, type RecallSummary } from "./recall.ts";
import { cleanInline, errorMessage, isPlainObject, truncate } from "./text.ts";
import {
	GRANT_ALIASES,
	STREAM_GRANTS,
	type AudienceDecision,
	type PersonaProfile,
	type StreamGrant,
	type StreamGrantAlias,
	type StreamGrantMap,
	type StreamGrantSource,
} from "./types.ts";

export type AdapterId = "voice" | "companion" | "memory" | "live";
export const ADAPTER_IDS: readonly AdapterId[] = ["voice", "companion", "memory", "live"];

export interface CompanionActionInput {
	action: "play_motion" | "set_expression";
	expression?: string;
	motion?: string;
}

export interface CompanionAdapter {
	applyAction(input: CompanionActionInput): unknown | Promise<unknown>;
}

export interface VoiceSpeakInput {
	text: string;
	tone?: string;
}

export interface VoiceAdapter {
	speak(input: VoiceSpeakInput): unknown | Promise<unknown>;
	stop?(): unknown | Promise<unknown>;
}

export interface MemoryAdapter {
	recall(query: string, options?: { limit?: number }): unknown | Promise<unknown>;
}

export interface LiveReplyInput {
	text: string;
	eventId?: string;
	user?: string;
}

export interface LiveAdapter {
	sendReply(input: LiveReplyInput): unknown | Promise<unknown>;
}

export interface StreamAdapters {
	voice?: VoiceAdapter;
	companion?: CompanionAdapter;
	memory?: MemoryAdapter;
	live?: LiveAdapter;
}

export function normalizeGrants(source: StreamGrantSource | undefined): StreamGrantMap {
	const result: StreamGrantMap = { "avatar-control": false, "voice-output": false, "external.send": false };
	let raw: unknown = source;
	if (typeof source === "function") {
		try {
			raw = source();
		} catch {
			return result;
		}
	}
	if (Array.isArray(raw)) {
		for (const entry of raw) {
			const grant = resolveGrantName(entry);
			if (grant) result[grant] = true;
		}
		return result;
	}
	if (isPlainObject(raw)) {
		for (const [key, value] of Object.entries(raw)) {
			if (value !== true) continue;
			const grant = resolveGrantName(key);
			if (grant) result[grant] = true;
		}
	}
	return result;
}

/** Map a Host-config grant name or alias to a canonical grant; unknown names are ignored. */
function resolveGrantName(value: unknown): StreamGrant | null {
	if (typeof value !== "string") return null;
	if ((STREAM_GRANTS as readonly string[]).includes(value)) return value as StreamGrant;
	if (Object.prototype.hasOwnProperty.call(GRANT_ALIASES, value)) {
		return GRANT_ALIASES[value as StreamGrantAlias];
	}
	return null;
}

export type AdapterReason = "ready" | "adapter_not_configured" | "host_grant_required" | "invalid_adapter";

export interface AdapterStatusEntry {
	id: AdapterId;
	configured: boolean;
	grantRequired: StreamGrant | null;
	granted: boolean;
	available: boolean;
	reason: AdapterReason;
}

const REQUIRED_METHOD: Record<AdapterId, string> = {
	companion: "applyAction",
	voice: "speak",
	memory: "recall",
	live: "sendReply",
};

const REQUIRED_GRANT: Record<AdapterId, StreamGrant | null> = {
	companion: "avatar-control",
	voice: "voice-output",
	memory: null,
	live: "external.send",
};

function adapterPresence(adapters: StreamAdapters | undefined, id: AdapterId): "missing" | "invalid" | "configured" {
	const adapter = adapters?.[id];
	if (adapter === undefined || adapter === null) return "missing";
	if (typeof adapter !== "object") return "invalid";
	const method = (adapter as Record<string, unknown>)[REQUIRED_METHOD[id]];
	return typeof method === "function" ? "configured" : "invalid";
}

export function getAdapterStatus(adapters: StreamAdapters | undefined, grants: StreamGrantMap): AdapterStatusEntry[] {
	return ADAPTER_IDS.map(id => {
		const presence = adapterPresence(adapters, id);
		const configured = presence === "configured";
		const grantRequired = REQUIRED_GRANT[id];
		const granted = grantRequired === null ? true : grants[grantRequired];
		let reason: AdapterReason;
		if (presence === "missing") reason = "adapter_not_configured";
		else if (presence === "invalid") reason = "invalid_adapter";
		else if (!granted) reason = "host_grant_required";
		else reason = "ready";
		return { id, configured, grantRequired, granted, available: configured && granted, reason };
	});
}

export function isAdapterAvailable(
	adapters: StreamAdapters | undefined,
	grants: StreamGrantMap,
	id: AdapterId,
): boolean {
	return getAdapterStatus(adapters, grants).some(entry => entry.id === id && entry.available);
}

/** Read-only memory recall adapter call with bounded query/result and no throws. */
export async function recallFromAdapter(memory: MemoryAdapter | undefined, query: unknown): Promise<RecallSummary> {
	const normalizedQuery = normalizeRecallQuery(query);
	if (!normalizedQuery) return { available: false, query: "", items: [], reason: "empty_query" };
	if (!memory || typeof memory !== "object" || typeof memory.recall !== "function") {
		return { available: false, query: normalizedQuery, items: [], reason: "adapter_not_configured" };
	}
	try {
		const raw = await memory.recall(normalizedQuery, { limit: 5 });
		if (isPlainObject(raw) && raw.available === false) {
			const reason =
				typeof raw.reason === "string" && cleanInline(raw.reason).length > 0
					? truncate(cleanInline(raw.reason), 64)
					: "adapter_error";
			return { available: false, query: normalizedQuery, items: [], reason };
		}
		const items = normalizeRecallItems(recallItemCandidates(raw));
		return items.length > 0
			? { available: true, query: normalizedQuery, items }
			: { available: true, query: normalizedQuery, items, reason: "no_results" };
	} catch {
		return { available: false, query: normalizedQuery, items: [], reason: "adapter_error" };
	}
}

export interface DispatchResult {
	adapter: "companion" | "voice" | "live";
	cueKind: "avatar" | "voice" | "outbound";
	ok: boolean;
	skipped?: "adapter_not_configured" | "host_grant_required" | "invalid_adapter";
	error?: string;
}

export interface DispatchSummary {
	results: DispatchResult[];
}

/** Dispatch validated cues and outbound intents through gated Host adapters. */
export async function dispatchReaction(
	adapters: StreamAdapters | undefined,
	grants: StreamGrantMap,
	decision: AudienceDecision,
	persona?: PersonaProfile,
): Promise<DispatchSummary> {
	const results: DispatchResult[] = [];
	const companionState = adapterPresence(adapters, "companion");
	const voiceState = adapterPresence(adapters, "voice");
	const liveState = adapterPresence(adapters, "live");

	for (const cue of decision.cues) {
		if (cue.kind === "avatar") {
			if (companionState === "missing") {
				results.push({ adapter: "companion", cueKind: "avatar", ok: true, skipped: "adapter_not_configured" });
				continue;
			}
			if (companionState === "invalid") {
				results.push({ adapter: "companion", cueKind: "avatar", ok: true, skipped: "invalid_adapter" });
				continue;
			}
			if (!grants["avatar-control"]) {
				results.push({ adapter: "companion", cueKind: "avatar", ok: true, skipped: "host_grant_required" });
				continue;
			}
			try {
				const input: CompanionActionInput = cue.motion
					? {
							action: "play_motion",
							motion: cue.motion,
							...(cue.expression ? { expression: cue.expression } : {}),
						}
					: { action: "set_expression", expression: cue.expression };
				await adapters!.companion!.applyAction(input);
				results.push({ adapter: "companion", cueKind: "avatar", ok: true });
			} catch (error) {
				results.push({ adapter: "companion", cueKind: "avatar", ok: false, error: errorMessage(error) });
			}
			continue;
		}
		if (voiceState === "missing") {
			results.push({ adapter: "voice", cueKind: "voice", ok: true, skipped: "adapter_not_configured" });
			continue;
		}
		if (voiceState === "invalid") {
			results.push({ adapter: "voice", cueKind: "voice", ok: true, skipped: "invalid_adapter" });
			continue;
		}
		if (!grants["voice-output"]) {
			results.push({ adapter: "voice", cueKind: "voice", ok: true, skipped: "host_grant_required" });
			continue;
		}
		try {
			await adapters!.voice!.speak({ text: cue.text, ...(persona?.tone ? { tone: persona.tone } : {}) });
			results.push({ adapter: "voice", cueKind: "voice", ok: true });
		} catch (error) {
			results.push({ adapter: "voice", cueKind: "voice", ok: false, error: errorMessage(error) });
		}
	}

	if (decision.outbound) {
		if (liveState === "missing") {
			results.push({ adapter: "live", cueKind: "outbound", ok: true, skipped: "adapter_not_configured" });
		} else if (liveState === "invalid") {
			results.push({ adapter: "live", cueKind: "outbound", ok: true, skipped: "invalid_adapter" });
		} else if (!grants["external.send"]) {
			results.push({ adapter: "live", cueKind: "outbound", ok: true, skipped: "host_grant_required" });
		} else {
			try {
				const outbound = decision.outbound;
				await adapters!.live!.sendReply({
					text: outbound.text,
					...(outbound.eventId ? { eventId: outbound.eventId } : {}),
					...(outbound.user ? { user: outbound.user } : {}),
				});
				results.push({ adapter: "live", cueKind: "outbound", ok: true });
			} catch (error) {
				results.push({ adapter: "live", cueKind: "outbound", ok: false, error: errorMessage(error) });
			}
		}
	}

	return { results };
}

export interface StopDispatchResult {
	adapter: "voice";
	action: "stop";
	ok: boolean;
	skipped?: "adapter_not_configured" | "invalid_adapter" | "no_stop_method";
	error?: string;
}

/** Safety stop: cancel any active voice output without requiring a content grant. */
export async function stopVoice(adapters: StreamAdapters | undefined): Promise<StopDispatchResult> {
	const voice = adapters?.voice;
	if (voice === undefined || voice === null) {
		return { adapter: "voice", action: "stop", ok: true, skipped: "adapter_not_configured" };
	}
	if (typeof voice !== "object" || typeof voice.speak !== "function") {
		return { adapter: "voice", action: "stop", ok: true, skipped: "invalid_adapter" };
	}
	if (typeof voice.stop !== "function") {
		return { adapter: "voice", action: "stop", ok: true, skipped: "no_stop_method" };
	}
	try {
		await voice.stop();
		return { adapter: "voice", action: "stop", ok: true };
	} catch (error) {
		return { adapter: "voice", action: "stop", ok: false, error: errorMessage(error) };
	}
}
