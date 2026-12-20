/** Audience event normalization and moderation/escalation gates. */
import { isSecretShapedMetaKey } from "./policy.ts";
import { cleanInline, isFiniteNumber, isPlainObject, truncate } from "./text.ts";
import {
	LIVE_EVENT_KINDS,
	type AudienceEvent,
	type LiveEventKind,
	type ModerationHook,
	type ModerationOutcome,
	type ModerationPolicy,
} from "./types.ts";

export type EventValidationCode =
	| "not_an_object"
	| "unsupported_kind"
	| "invalid_user"
	| "invalid_content"
	| "missing_content"
	| "content_too_large";

export type EventNormalization =
	| { ok: true; event: AudienceEvent }
	| { ok: false; code: EventValidationCode; message: string };

const MAX_RAW_CONTENT_LENGTH = 4000;
const MAX_USER_FIELD_LENGTH = 64;
const MAX_EVENT_ID_LENGTH = 128;
const MAX_META_ENTRIES = 16;

const KIND_ALIASES: Record<string, LiveEventKind> = {
	danmaku: "danmaku",
	super_chat: "super_chat",
	superchat: "super_chat",
	superchatmessage: "super_chat",
	gift: "gift",
	member: "member",
	guard: "member",
	room_status: "room_status",
	roomstatus: "room_status",
};

function normalizeEventKind(raw: unknown): LiveEventKind | null {
	if (typeof raw !== "string") return null;
	const normalized = raw.trim().toLowerCase().replace(/[-\s]+/g, "_");
	const compact = normalized.replace(/_/g, "");
	if (Object.prototype.hasOwnProperty.call(KIND_ALIASES, normalized)) return KIND_ALIASES[normalized];
	if (Object.prototype.hasOwnProperty.call(KIND_ALIASES, compact)) return KIND_ALIASES[compact];
	return null;
}

function normalizeUserField(raw: unknown): string {
	if (typeof raw === "string") return truncate(cleanInline(raw), MAX_USER_FIELD_LENGTH);
	if (isFiniteNumber(raw)) return truncate(String(raw), MAX_USER_FIELD_LENGTH);
	return "";
}

function normalizeEventUser(raw: unknown, kind: LiveEventKind): { id: string; name: string } | null {
	if (raw === undefined || raw === null) {
		if (kind === "room_status") return { id: "system", name: "system" };
		return null;
	}
	if (typeof raw === "string" || isFiniteNumber(raw)) {
		const value = normalizeUserField(raw);
		return value ? { id: value, name: value } : null;
	}
	if (!isPlainObject(raw)) return null;
	const id = normalizeUserField(raw.id);
	const name = normalizeUserField(raw.name);
	if (!id && !name) return null;
	return { id: id || name, name: name || id };
}

function normalizeMeta(raw: unknown): Record<string, string | number | boolean> {
	const result: Record<string, string | number | boolean> = {};
	if (!isPlainObject(raw)) return result;
	let count = 0;
	for (const [key, value] of Object.entries(raw)) {
		if (count >= MAX_META_ENTRIES) break;
		const normalizedKey = key.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 32);
		if (!normalizedKey) continue;
		if (normalizedKey === "__proto__" || normalizedKey === "constructor" || normalizedKey === "prototype") continue;
		if (isSecretShapedMetaKey(normalizedKey)) continue;
		if (typeof value === "boolean") {
			result[normalizedKey] = value;
			count += 1;
		} else if (isFiniteNumber(value)) {
			result[normalizedKey] = value;
			count += 1;
		} else if (typeof value === "string") {
			const cleaned = truncate(cleanInline(value), 128);
			if (cleaned) {
				result[normalizedKey] = cleaned;
				count += 1;
			}
		}
	}
	return result;
}

export function normalizeAudienceEvent(raw: unknown, options: { now: number }): EventNormalization {
	if (!isPlainObject(raw)) {
		return { ok: false, code: "not_an_object", message: "Audience event must be an object." };
	}
	const kind = normalizeEventKind(raw.kind);
	if (!kind || !(LIVE_EVENT_KINDS as readonly string[]).includes(kind)) {
		return {
			ok: false,
			code: "unsupported_kind",
			message: "Audience event kind must be danmaku, super_chat, gift, member, or room_status.",
		};
	}
	const user = normalizeEventUser(raw.user, kind);
	if (!user) {
		return { ok: false, code: "invalid_user", message: "Audience event requires a user name or id." };
	}

	let content = "";
	if (raw.content !== undefined && raw.content !== null) {
		if (typeof raw.content !== "string") {
			return { ok: false, code: "invalid_content", message: "Audience event content must be a string." };
		}
		if (raw.content.length > MAX_RAW_CONTENT_LENGTH) {
			return { ok: false, code: "content_too_large", message: "Audience event content is too large." };
		}
		content = cleanInline(raw.content);
		if (content.length > MAX_RAW_CONTENT_LENGTH) {
			return { ok: false, code: "content_too_large", message: "Audience event content is too large." };
		}
	}
	if ((kind === "danmaku" || kind === "super_chat") && content.length === 0) {
		return { ok: false, code: "missing_content", message: "Danmaku and super chat events require content." };
	}

	const id = typeof raw.id === "string" ? truncate(cleanInline(raw.id), MAX_EVENT_ID_LENGTH) : "";
	const timestamp = isFiniteNumber(raw.timestamp) && raw.timestamp > 0 ? raw.timestamp : options.now;

	return {
		ok: true,
		event: { id, kind, user, content, timestamp, meta: normalizeMeta(raw.meta) },
	};
}

const URL_PATTERN = /(?:https?:\/\/|www\.)/i;

/** Pure moderation gate: structural limits, keyword/link rules, and an optional fail-closed Host hook. */
export function moderateEvent(
	event: AudienceEvent,
	policy: ModerationPolicy,
	hook?: ModerationHook,
): ModerationOutcome {
	const reasons: string[] = [];
	if (event.content.length > policy.maxContentLength) reasons.push("content_too_long");
	if (!policy.allowLinks && URL_PATTERN.test(event.content)) reasons.push("link_not_allowed");
	const haystack = event.content.toLowerCase();
	for (const keyword of policy.blockedKeywords) {
		if (keyword && haystack.includes(keyword)) {
			reasons.push("blocked_keyword");
			break;
		}
	}
	if (typeof hook === "function") {
		try {
			const decision = hook(event);
			if (decision && decision.action === "block") {
				const reason = typeof decision.reason === "string" ? cleanInline(decision.reason) : "";
				reasons.push(reason ? truncate(reason, 64) : "moderation_hook");
			}
		} catch {
			reasons.push("moderation_hook_error");
		}
	}
	const unique = [...new Set(reasons)];
	return { blocked: unique.length > 0, reasons: unique };
}

export function summarizeEvent(event: AudienceEvent, includeContent: boolean): {
	id: string;
	kind: LiveEventKind;
	user: { id: string; name: string };
	content: string;
	contentLength: number;
} {
	return {
		id: event.id,
		kind: event.kind,
		user: { id: event.user.id, name: event.user.name },
		content: includeContent ? truncate(event.content, 500) : "",
		contentLength: event.content.length,
	};
}
