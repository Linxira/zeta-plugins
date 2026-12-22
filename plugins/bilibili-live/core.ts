/**
 * Pure Bilibili live event core.
 *
 * Everything in this module is offline and deterministic: normalization,
 * size/field limits, moderation hooks, event identity/dedup, a bounded ring
 * queue, sliding-window rate limiting, cursor reads, and grant-gated outbound
 * send dispatch. There is no network, timer, filesystem, or credential access,
 * and unknown/secret-shaped fields in raw payloads are dropped because
 * normalization only reads an explicit whitelist of fields.
 */

export const LIVE_EVENT_KINDS = ["danmaku", "super_chat", "gift", "member", "room_status"] as const;
export type LiveEventKind = (typeof LIVE_EVENT_KINDS)[number];

/** The one Host grant scope that can authorize an outbound send or reply. */
export const SEND_GRANT = "external.send";

export const DEFAULT_MAX_QUEUE_SIZE = 200;
export const DEFAULT_MAX_RAW_BYTES = 16 * 1024;
export const DEFAULT_MAX_CONTENT_LENGTH = 500;
export const DEFAULT_MAX_USER_NAME_LENGTH = 64;
export const DEFAULT_DEDUPE_WINDOW = 2048;
export const DEFAULT_RATE_LIMIT = { max: 8, windowMs: 5000 } as const;
export const DEFAULT_EVENT_LIMIT = 50;
export const DEFAULT_REDACTED_TEXT = "[redacted]";

// ============================================================================
// Types
// ============================================================================

export interface LiveEventUser {
	id: string;
	name: string;
}

export type LiveEventMetaValue = string | number | boolean;

export interface NormalizedEvent {
	id: string;
	kind: LiveEventKind;
	roomId: string;
	timestamp: number;
	user: LiveEventUser;
	content: string;
	price?: number;
	highlighted: boolean;
	redacted: boolean;
	meta: Record<string, LiveEventMetaValue>;
}

export interface QueuedEvent extends NormalizedEvent {
	seq: number;
}

export type RoomLiveStatus = "live" | "offline" | "round";

export interface RoomStatus {
	roomId: string;
	liveStatus: RoomLiveStatus;
	title?: string;
	viewerCount?: number;
	timestamp: number;
	seq: number;
}

export type NormalizeErrorCode =
	| "invalid-input"
	| "payload-too-large"
	| "unsupported-kind"
	| "missing-field"
	| "invalid-field"
	| "field-too-large"
	| "content-too-large"
	| "blocked";

export interface ModerationInput {
	direction: "inbound" | "outbound";
	kind: LiveEventKind | "reply";
	roomId: string;
	user: string;
	content: string;
}

export interface ModerationDecision {
	action: "allow" | "block" | "redact";
	reason?: string;
	replacement?: string;
}

export type ModerationHook = (input: ModerationInput) => ModerationDecision | void;

export interface KeywordModerationOptions {
	action?: "block" | "redact";
	reason?: string;
	replacement?: string;
	caseSensitive?: boolean;
}

/**
 * Build a moderation hook that matches literal keywords. Reasons never echo
 * the matched keyword. Outbound moderation is opt-in through the same hooks.
 */
export function createKeywordModerationHook(
	keywords: readonly string[],
	options: KeywordModerationOptions = {},
): ModerationHook {
	const needles = keywords.map(keyword => String(keyword).trim()).filter(Boolean);
	const caseSensitive = options.caseSensitive ?? false;
	const haystackNeedles = caseSensitive ? needles : needles.map(needle => needle.toLowerCase());
	const action = options.action ?? "block";
	const reason = options.reason ?? "sensitive-content";
	return input => {
		const haystack = caseSensitive ? input.content : input.content.toLowerCase();
		if (!haystackNeedles.some(needle => haystack.includes(needle))) return { action: "allow" };
		if (action === "redact") return { action: "redact", reason, replacement: options.replacement };
		return { action, reason };
	};
}

export interface NormalizeOptions {
	roomId?: string;
	now?: () => number;
	maxRawBytes?: number;
	maxContentLength?: number;
	maxUserNameLength?: number;
	moderationHooks?: readonly ModerationHook[];
}

export interface NormalizedOutcome {
	ok: true;
	event: NormalizedEvent;
	moderation: { redacted: boolean; reasons: string[] };
}

export interface NormalizeFailure {
	ok: false;
	code: NormalizeErrorCode;
	message: string;
	reasons?: string[];
}

export type NormalizeResult = NormalizedOutcome | NormalizeFailure;

// ============================================================================
// Small pure helpers
// ============================================================================

const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const ROOM_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const REPLY_TO_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_TIMESTAMP_MS = 4_102_444_800_000; // 2100-01-01T00:00:00Z

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanText(value: string): string {
	return value.replace(CONTROL_CHARS, "").trim();
}

function fail(code: NormalizeErrorCode, message: string, reasons?: string[]): NormalizeFailure {
	return reasons ? { ok: false, code, message, reasons } : { ok: false, code, message };
}

function readFirstString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
	for (const key of keys) {
		const value = record[key];
		if (typeof value === "string") {
			const cleaned = cleanText(value);
			if (cleaned.length > 0) return cleaned;
		} else if (typeof value === "number" && Number.isFinite(value)) {
			return String(value);
		}
	}
	return undefined;
}

function readContentField(
	record: Record<string, unknown>,
	keys: readonly string[],
): { ok: true; value: string | undefined } | { ok: false } {
	for (const key of keys) {
		const value = record[key];
		if (value === undefined || value === null) continue;
		if (typeof value !== "string") return { ok: false };
		const cleaned = cleanText(value);
		if (cleaned.length > 0) return { ok: true, value: cleaned };
	}
	return { ok: true, value: undefined };
}

function readRawId(record: Record<string, unknown>): { ok: true; value: string | undefined } | { ok: false } {
	for (const key of ["id", "eventId", "event_id", "msgId", "msg_id", "msg_key"]) {
		if (!(key in record)) continue;
		const value = record[key];
		if (value === undefined || value === null) continue;
		if (typeof value === "number" && Number.isFinite(value)) return { ok: true, value: String(value) };
		if (typeof value === "string") {
			const cleaned = cleanText(value);
			if (!cleaned) return { ok: true, value: undefined };
			if (cleaned.length > 128) return { ok: false };
			return { ok: true, value: cleaned };
		}
		return { ok: false };
	}
	return { ok: true, value: undefined };
}

function readRoomId(
	record: Record<string, unknown>,
	fallback: string | undefined,
): { ok: true; value: string } | { ok: false; message: string } {
	let value: string | undefined;
	for (const key of ["roomId", "room_id", "room"]) {
		const raw = record[key];
		if (raw === undefined || raw === null) continue;
		if (typeof raw === "string" && raw.trim()) {
			value = cleanText(raw);
			break;
		}
		if (typeof raw === "number" && Number.isFinite(raw)) {
			value = String(raw);
			break;
		}
		return { ok: false, message: "roomId is invalid" };
	}
	if (value === undefined) value = fallback;
	if (value === undefined || value === "") return { ok: true, value: "" };
	if (!ROOM_ID_PATTERN.test(value)) return { ok: false, message: "roomId is invalid" };
	return { ok: true, value };
}

function readTimestamp(
	record: Record<string, unknown>,
	now: () => number,
): { ok: true; value: number } | { ok: false; message: string } {
	let present = false;
	let raw: unknown;
	for (const key of ["timestamp", "ts", "time"]) {
		if (key in record && record[key] !== undefined && record[key] !== null) {
			present = true;
			raw = record[key];
			break;
		}
	}
	if (!present) return { ok: true, value: Math.round(now()) };

	let ms: number;
	if (typeof raw === "number") {
		if (!Number.isFinite(raw) || raw <= 0) return { ok: false, message: "timestamp is invalid" };
		ms = raw < 1e12 ? raw * 1000 : raw;
	} else if (typeof raw === "string") {
		const trimmed = raw.trim();
		if (!trimmed) return { ok: false, message: "timestamp is invalid" };
		const numeric = Number(trimmed);
		if (Number.isFinite(numeric)) {
			if (numeric <= 0) return { ok: false, message: "timestamp is invalid" };
			ms = numeric < 1e12 ? numeric * 1000 : numeric;
		} else {
			const parsed = Date.parse(trimmed);
			if (!Number.isFinite(parsed)) return { ok: false, message: "timestamp is invalid" };
			ms = parsed;
		}
	} else {
		return { ok: false, message: "timestamp is invalid" };
	}
	if (!Number.isFinite(ms) || ms <= 0 || ms > MAX_TIMESTAMP_MS) {
		return { ok: false, message: "timestamp is out of range" };
	}
	return { ok: true, value: Math.round(ms) };
}

function readUser(
	record: Record<string, unknown>,
	maxUserNameLength: number,
): { ok: true; user: LiveEventUser } | { ok: false; code: NormalizeErrorCode; message: string } {
	let name: string | undefined;
	let id: string | undefined;
	const rawUser = record.user;
	if (isRecord(rawUser)) {
		name = readFirstString(rawUser, ["name", "uname", "userName", "username"]);
		id = readFirstString(rawUser, ["id", "uid", "userId", "user_id"]);
	} else if (typeof rawUser === "string") {
		name = cleanText(rawUser) || undefined;
	} else if (rawUser !== undefined && rawUser !== null) {
		return { ok: false, code: "invalid-field", message: "user is invalid" };
	}
	if (name === undefined) name = readFirstString(record, ["uname", "userName", "username"]);
	if (id === undefined) id = readFirstString(record, ["uid", "userId", "user_id"]);
	if (!name) return { ok: false, code: "missing-field", message: "user name is required" };
	if (name.length > maxUserNameLength) {
		return { ok: false, code: "field-too-large", message: `user name exceeds ${maxUserNameLength} characters` };
	}
	if (id !== undefined && id.length > 64) {
		return { ok: false, code: "field-too-large", message: "user id exceeds 64 characters" };
	}
	return { ok: true, user: { id: id ?? "", name } };
}

function readOptionalPrice(
	record: Record<string, unknown>,
): { ok: true; value: number | undefined } | { ok: false; message: string } {
	for (const key of ["price", "amount"]) {
		if (!(key in record) || record[key] === undefined || record[key] === null) continue;
		const raw = record[key];
		if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
			return { ok: false, message: `${key} is invalid` };
		}
		return { ok: true, value: Math.round(raw * 1000) / 1000 };
	}
	// Gift coin normalization: 1000 gold coins = 1 RMB (reference feed semantics).
	const coinType = readFirstString(record, ["coinType", "coin_type"]);
	const totalCoin = record.totalCoin ?? record.total_coin;
	if (
		coinType?.toLowerCase() === "gold" &&
		typeof totalCoin === "number" &&
		Number.isFinite(totalCoin) &&
		totalCoin >= 0
	) {
		return { ok: true, value: Math.round((totalCoin / 1000) * 1000) / 1000 };
	}
	return { ok: true, value: undefined };
}

function normalizeKind(value: string): LiveEventKind | null {
	const key = value.trim().toLowerCase().replace(/[\s_-]+/g, "_");
	switch (key) {
		case "danmaku":
		case "danmu":
		case "chat":
		case "comment":
			return "danmaku";
		case "super_chat":
		case "superchat":
		case "sc":
			return "super_chat";
		case "gift":
		case "combo_gift":
			return "gift";
		case "member":
		case "guard_buy":
		case "guard":
		case "join":
		case "enter":
			return "member";
		case "room_status":
		case "roomstatus":
		case "room":
		case "live_status":
		case "livestatus":
			return "room_status";
		default:
			return null;
	}
}

function normalizeLiveStatus(value: unknown): RoomLiveStatus | null {
	if (typeof value === "number") {
		if (value === 0) return "offline";
		if (value === 1) return "live";
		if (value === 2) return "round";
		return null;
	}
	if (typeof value === "string") {
		const key = value.trim().toLowerCase();
		if (key === "0" || key === "offline" || key === "closed" || key === "close") return "offline";
		if (key === "1" || key === "live" || key === "open" || key === "streaming") return "live";
		if (key === "2" || key === "round" || key === "carousel" || key === "round_play") return "round";
	}
	return null;
}

function fnv1a(input: string, seed: number): number {
	let hash = seed >>> 0;
	for (let i = 0; i < input.length; i++) {
		hash ^= input.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash >>> 0;
}

function fingerprintEvent(event: NormalizedEvent): string {
	const base = [
		event.kind,
		event.roomId,
		event.user.id,
		event.user.name,
		event.content,
		String(event.timestamp),
		event.price === undefined ? "" : String(event.price),
		JSON.stringify(event.meta),
	].join("\u001f");
	const high = fnv1a(base, 0x811c9dc5).toString(16).padStart(8, "0");
	const low = fnv1a(base, 0x9e3779b9).toString(16).padStart(8, "0");
	return `fp:${high}${low}`;
}

function applyModeration(
	content: string,
	input: Omit<ModerationInput, "content">,
	maxContentLength: number,
	hooks: readonly ModerationHook[],
): { ok: true; content: string; redacted: boolean; reasons: string[] } | NormalizeFailure {
	let current = content;
	let redacted = false;
	const reasons: string[] = [];
	for (const hook of hooks) {
		let decision: ModerationDecision | void;
		try {
			decision = hook({ ...input, content: current });
		} catch {
			return fail("blocked", "event blocked by moderation hook failure", ["moderation-error"]);
		}
		if (!decision || decision.action === "allow") continue;
		if (decision.action === "block") {
			const reason = decision.reason ?? "blocked";
			reasons.push(reason);
			return fail("blocked", `event blocked by moderation: ${reasons.join(", ")}`, reasons);
		}
		if (decision.action === "redact") {
			let replacement = cleanText(decision.replacement ?? DEFAULT_REDACTED_TEXT) || DEFAULT_REDACTED_TEXT;
			if (replacement.length > maxContentLength) replacement = DEFAULT_REDACTED_TEXT;
			current = replacement;
			redacted = true;
			reasons.push(decision.reason ?? "redacted");
		}
	}
	return { ok: true, content: current, redacted, reasons };
}

// ============================================================================
// Normalization
// ============================================================================

/**
 * Parse, validate, size-limit, moderate, and normalize one raw event object
 * into the canonical event shape. Pure: no state is mutated and no event is
 * enqueued. Unknown fields (including stream keys, cookies, tokens) are never
 * copied into the result.
 */
export function normalizeEvent(raw: unknown, options: NormalizeOptions = {}): NormalizeResult {
	if (!isRecord(raw)) return fail("invalid-input", "event must be a JSON object");

	const maxRawBytes = options.maxRawBytes ?? DEFAULT_MAX_RAW_BYTES;
	let rawBytes: number;
	try {
		const serialized = JSON.stringify(raw);
		rawBytes = new TextEncoder().encode(serialized ?? "").byteLength;
	} catch {
		return fail("invalid-input", "event is not serializable");
	}
	if (rawBytes > maxRawBytes) {
		return fail("payload-too-large", `event payload exceeds ${maxRawBytes} bytes`);
	}

	const now = options.now ?? (() => Date.now());
	const maxContentLength = options.maxContentLength ?? DEFAULT_MAX_CONTENT_LENGTH;
	const maxUserNameLength = options.maxUserNameLength ?? DEFAULT_MAX_USER_NAME_LENGTH;

	const kindValue = readFirstString(raw, ["kind", "type", "event"]);
	if (!kindValue) return fail("missing-field", "event kind is required");
	const kind = normalizeKind(kindValue);
	if (!kind) return fail("unsupported-kind", "unsupported event kind");

	const roomResult = readRoomId(raw, options.roomId);
	if (!roomResult.ok) return fail("invalid-field", roomResult.message);
	const roomId = roomResult.value;

	const timestampResult = readTimestamp(raw, now);
	if (!timestampResult.ok) return fail("invalid-field", timestampResult.message);
	const timestamp = timestampResult.value;

	const idResult = readRawId(raw);
	if (!idResult.ok) return fail("invalid-field", "event id is invalid");

	const user: LiveEventUser = { id: "", name: "" };
	const meta: Record<string, LiveEventMetaValue> = {};
	let content = "";
	let price: number | undefined;
	let highlighted = false;

	switch (kind) {
		case "danmaku": {
			const userResult = readUser(raw, maxUserNameLength);
			if (!userResult.ok) return fail(userResult.code, userResult.message);
			user.id = userResult.user.id;
			user.name = userResult.user.name;
			const contentResult = readContentField(raw, ["content", "message", "text", "msg"]);
			if (!contentResult.ok) return fail("invalid-field", "content is invalid");
			if (!contentResult.value) return fail("missing-field", "danmaku content is required");
			content = contentResult.value;
			break;
		}
		case "super_chat": {
			const userResult = readUser(raw, maxUserNameLength);
			if (!userResult.ok) return fail(userResult.code, userResult.message);
			user.id = userResult.user.id;
			user.name = userResult.user.name;
			const contentResult = readContentField(raw, ["content", "message", "text"]);
			if (!contentResult.ok) return fail("invalid-field", "content is invalid");
			if (!contentResult.value) return fail("missing-field", "super chat content is required");
			content = contentResult.value;
			const priceResult = readOptionalPrice(raw);
			if (!priceResult.ok) return fail("invalid-field", priceResult.message);
			price = priceResult.value;
			highlighted = price !== undefined && price >= 100;
			break;
		}
		case "gift": {
			const userResult = readUser(raw, maxUserNameLength);
			if (!userResult.ok) return fail(userResult.code, userResult.message);
			user.id = userResult.user.id;
			user.name = userResult.user.name;
			const giftName = readFirstString(raw, ["giftName", "gift_name", "gift"]);
			if (!giftName) return fail("missing-field", "gift name is required");
			if (giftName.length > 120) return fail("field-too-large", "gift name exceeds 120 characters");
			const countRaw = raw.count ?? raw.num ?? 1;
			if (
				typeof countRaw !== "number" ||
				!Number.isInteger(countRaw) ||
				countRaw < 1 ||
				countRaw > 1_000_000
			) {
				return fail("invalid-field", "gift count is invalid");
			}
			const action = readFirstString(raw, ["action"]);
			if (action !== undefined && action.length > 32) {
				return fail("field-too-large", "gift action exceeds 32 characters");
			}
			content = action ? `${action} ${giftName} x${countRaw}` : `${giftName} x${countRaw}`;
			const priceResult = readOptionalPrice(raw);
			if (!priceResult.ok) return fail("invalid-field", priceResult.message);
			price = priceResult.value;
			meta.giftName = giftName;
			meta.count = countRaw;
			if (action !== undefined) meta.action = action;
			const coinType = readFirstString(raw, ["coinType", "coin_type"]);
			if (coinType !== undefined) meta.coinType = coinType.slice(0, 16);
			const totalCoin = raw.totalCoin ?? raw.total_coin;
			if (typeof totalCoin === "number" && Number.isFinite(totalCoin) && totalCoin >= 0) {
				meta.totalCoin = totalCoin;
			}
			break;
		}
		case "member": {
			const userResult = readUser(raw, maxUserNameLength);
			if (!userResult.ok) return fail(userResult.code, userResult.message);
			user.id = userResult.user.id;
			user.name = userResult.user.name;
			const contentResult = readContentField(raw, ["content", "message", "text"]);
			if (!contentResult.ok) return fail("invalid-field", "content is invalid");
			const guardRaw = raw.guardLevel ?? raw.guard_level;
			if (guardRaw !== undefined && guardRaw !== null) {
				let guardLevel: number;
				if (typeof guardRaw === "number" && Number.isInteger(guardRaw)) guardLevel = guardRaw;
				else if (typeof guardRaw === "string" && /^[1-3]$/.test(guardRaw.trim())) guardLevel = Number(guardRaw);
				else return fail("invalid-field", "guardLevel is invalid");
				if (guardLevel < 1 || guardLevel > 3) return fail("invalid-field", "guardLevel is invalid");
				const countRaw = raw.count ?? raw.num ?? 1;
				if (
					typeof countRaw !== "number" ||
					!Number.isInteger(countRaw) ||
					countRaw < 1 ||
					countRaw > 1_000_000
				) {
					return fail("invalid-field", "member count is invalid");
				}
				const guardName = guardLevel === 1 ? "Governor" : guardLevel === 2 ? "Admiral" : "Captain";
				const priceResult = readOptionalPrice(raw);
				if (!priceResult.ok) return fail("invalid-field", priceResult.message);
				price = priceResult.value;
				content = contentResult.value ?? `${guardName} x${countRaw}`;
				highlighted = true;
				meta.action = "guard_buy";
				meta.guardLevel = guardLevel;
				meta.guardName = guardName;
				meta.count = countRaw;
			} else {
				const rawAction = readFirstString(raw, ["action"]);
				const action = (rawAction ?? "enter").toLowerCase();
				if (action.length > 32) return fail("field-too-large", "member action exceeds 32 characters");
				if (!contentResult.value && rawAction === undefined) {
					// Fall back to a generated entrance line for plain member events.
					content = `${user.name} entered the room`;
				} else {
					content = contentResult.value ?? `${user.name} ${action}`;
				}
				meta.action = action;
			}
			break;
		}
		case "room_status": {
			const statusRaw = raw.liveStatus ?? raw.live_status ?? raw.status ?? raw.state;
			if (statusRaw === undefined || statusRaw === null) {
				return fail("missing-field", "room status is required");
			}
			const liveStatus = normalizeLiveStatus(statusRaw);
			if (!liveStatus) return fail("invalid-field", "room status is invalid");
			if (!roomId) return fail("missing-field", "roomId is required for room_status");
			const titleResult = readContentField(raw, ["title", "roomTitle", "room_title"]);
			if (!titleResult.ok) return fail("invalid-field", "title is invalid");
			const title = titleResult.value;
			if (title !== undefined && title.length > maxContentLength) {
				return fail("content-too-large", `title exceeds ${maxContentLength} characters`);
			}
			const viewerRaw = raw.viewerCount ?? raw.viewer_count ?? raw.online;
			let viewerCount: number | undefined;
			if (viewerRaw !== undefined && viewerRaw !== null) {
				if (
					typeof viewerRaw !== "number" ||
					!Number.isFinite(viewerRaw) ||
					viewerRaw < 0 ||
					!Number.isInteger(viewerRaw)
				) {
					return fail("invalid-field", "viewerCount is invalid");
				}
				viewerCount = viewerRaw;
			}
			content = title ?? liveStatus;
			meta.liveStatus = liveStatus;
			if (title !== undefined) meta.title = title;
			if (viewerCount !== undefined) meta.viewerCount = viewerCount;
			break;
		}
	}

	if (content.length > maxContentLength) {
		return fail("content-too-large", `content exceeds ${maxContentLength} characters`);
	}

	const moderation = applyModeration(
		content,
		{ direction: "inbound", kind, roomId, user: user.name },
		maxContentLength,
		options.moderationHooks ?? [],
	);
	if (!moderation.ok) return moderation;
	content = moderation.content;

	const event: NormalizedEvent = {
		id: idResult.value ?? "",
		kind,
		roomId,
		timestamp,
		user,
		content,
		...(price !== undefined ? { price } : {}),
		highlighted,
		redacted: moderation.redacted,
		meta,
	};
	if (!event.id) event.id = fingerprintEvent(event);

	return {
		ok: true,
		event,
		moderation: { redacted: moderation.redacted, reasons: moderation.reasons },
	};
}

// ============================================================================
// Bounded queue, rate limit, pipeline
// ============================================================================

export class BoundedEventQueue {
	private readonly slots: (QueuedEvent | undefined)[];
	private head = 0;
	private count = 0;
	dropped = 0;

	constructor(readonly maxSize: number) {
		if (!Number.isInteger(maxSize) || maxSize < 1) {
			throw new RangeError("maxSize must be a positive integer");
		}
		this.slots = new Array<QueuedEvent | undefined>(maxSize);
	}

	get size(): number {
		return this.count;
	}

	push(event: QueuedEvent): void {
		if (this.count < this.maxSize) {
			this.slots[(this.head + this.count) % this.maxSize] = event;
			this.count += 1;
			return;
		}
		this.slots[this.head] = event;
		this.head = (this.head + 1) % this.maxSize;
		this.dropped += 1;
	}

	toArray(): QueuedEvent[] {
		const out: QueuedEvent[] = [];
		for (let i = 0; i < this.count; i++) {
			const item = this.slots[(this.head + i) % this.maxSize];
			if (item) out.push(item);
		}
		return out;
	}

	clear(): void {
		this.slots.fill(undefined);
		this.head = 0;
		this.count = 0;
		this.dropped = 0;
	}
}

export interface RateLimitPolicy {
	max: number;
	windowMs: number;
}

class SlidingWindowLimiter {
	private readonly hits = new Map<string, number[]>();
	private readonly maxKeys = 4096;

	constructor(private readonly policy: RateLimitPolicy) {
		if (!Number.isInteger(policy.max) || policy.max < 1) {
			throw new RangeError("rate limit max must be a positive integer");
		}
		if (!Number.isFinite(policy.windowMs) || policy.windowMs <= 0) {
			throw new RangeError("rate limit windowMs must be positive");
		}
	}

	allow(key: string, now: number): boolean {
		const cutoff = now - this.policy.windowMs;
		let timestamps = this.hits.get(key);
		if (!timestamps) {
			if (this.hits.size >= this.maxKeys) {
				const oldestKey = this.hits.keys().next().value;
				if (oldestKey !== undefined) this.hits.delete(oldestKey);
			}
			this.hits.set(key, [now]);
			return true;
		}
		let expired = 0;
		while (expired < timestamps.length && timestamps[expired] <= cutoff) expired += 1;
		if (expired > 0) timestamps.splice(0, expired);
		if (timestamps.length >= this.policy.max) return false;
		timestamps.push(now);
		return true;
	}

	clear(): void {
		this.hits.clear();
	}
}

export interface LiveEventPipelineOptions {
	roomId?: string;
	maxQueueSize?: number;
	maxRawBytes?: number;
	maxContentLength?: number;
	maxUserNameLength?: number;
	dedupeWindow?: number;
	rateLimit?: RateLimitPolicy | false;
	moderationHooks?: readonly ModerationHook[];
	now?: () => number;
}

export type IngestStatus = "accepted" | "duplicate" | "blocked" | "rate_limited" | "invalid";

export interface IngestResult {
	status: IngestStatus;
	cursor: number;
	event?: QueuedEvent;
	code?: string;
	message?: string;
}

export interface EventWindow {
	cursor: number;
	events: QueuedEvent[];
	reset: boolean;
	truncated: boolean;
}

// ============================================================================
// Windowed digest (pure; no timers/network)
// ============================================================================

export interface DigestEvent {
	id: string;
	seq: number;
	kind: LiveEventKind;
	user: LiveEventUser;
	content: string;
	price?: number;
}

export interface LiveDigest {
	window: {
		fromSeq: number | null;
		toSeq: number;
		count: number;
		reset: boolean;
		truncated: boolean;
	};
	counts: Record<LiveEventKind, number>;
	highlights: DigestEvent[];
	questions: DigestEvent[];
	topUsers: Array<{ user: LiveEventUser; count: number; kinds: LiveEventKind[] }>;
	topics: Array<{ term: string; count: number }>;
	room: RoomStatus | null;
}

export interface DigestOptions {
	maxTopics?: number;
	maxQuestions?: number;
	maxHighlights?: number;
	maxUsers?: number;
}

export interface LiveDigestOptions extends DigestOptions {
	since?: number;
	limit?: number;
}

const DIGEST_KIND_WEIGHT: Record<LiveEventKind, number> = {
	super_chat: 100,
	gift: 80,
	member: 60,
	danmaku: 10,
	room_status: 0,
};

const TOPIC_STOPWORDS: Readonly<Record<string, true>> = {
	the: true, and: true, you: true, that: true, this: true, for: true, with: true, have: true,
	not: true, are: true, but: true, was: true, what: true, just: true, from: true, they: true,
	your: true, about: true, there: true, here: true, 主播: true, 直播: true, 这个: true,
	那个: true, 什么: true, 我们: true, 你们: true, 他们: true, 就是: true, 然后: true,
	可以: true, 一个: true, 不是: true, 没有: true, 现在: true, 真的: true, 好的: true,
	谢谢: true, 哈哈: true, 一下: true, 还是: true, 已经: true, 怎么: true, 这么: true,
	因为: true, 所以: true,
};

function compareDigestText(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

function digestEvent(event: QueuedEvent): DigestEvent {
	return {
		id: event.id,
		seq: event.seq,
		kind: event.kind,
		user: { id: event.user.id, name: event.user.name },
		content: event.content.slice(0, 200),
		...(event.price !== undefined ? { price: event.price } : {}),
	};
}

function digestPriority(event: QueuedEvent): number {
	const price = typeof event.price === "number" && Number.isFinite(event.price) ? Math.max(0, event.price) : 0;
	return DIGEST_KIND_WEIGHT[event.kind] + Math.min(price, 10_000) / 100 + event.seq / 1_000_000;
}

function digestTopics(
	events: readonly QueuedEvent[],
	maxTopics: number,
): Array<{ term: string; count: number }> {
	const counts = new Map<string, number>();
	const add = (term: string): void => {
		const normalized = term.trim().toLowerCase();
		if (normalized.length < 2 || TOPIC_STOPWORDS[normalized] === true) return;
		counts.set(normalized, (counts.get(normalized) ?? 0) + 1);
	};
	for (const event of events) {
		if (event.kind === "room_status") continue;
		const content = event.content;
		for (const match of content.matchAll(/[A-Za-z0-9_]{2,}/g)) add(match[0]!);
		for (const run of content.matchAll(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]{2,}/g)) {
			const chars = Array.from(run[0]!);
			for (let index = 0; index < chars.length - 1; index += 1) {
				add(`${chars[index]}${chars[index + 1]}`);
				if (counts.size > 4096) break;
			}
		}
	}
	return [...counts.entries()]
		.sort((a, b) => b[1] - a[1] || compareDigestText(a[0], b[0]))
		.slice(0, maxTopics)
		.map(([term, count]) => ({ term, count }));
}

/**
 * Build a bounded window digest from retained events. This is intentionally
 * deterministic and side-effect free; the pipeline supplies `reset`/`truncated`
 * from its cursor window.
 */
export function buildLiveDigest(
	events: readonly QueuedEvent[],
	options: DigestOptions = {},
	room: RoomStatus | null = null,
): LiveDigest {
	const counts: Record<LiveEventKind, number> = {
		danmaku: 0,
		super_chat: 0,
		gift: 0,
		member: 0,
		room_status: 0,
	};
	const highlights: QueuedEvent[] = [];
	const questions: QueuedEvent[] = [];
	const users = new Map<string, { user: LiveEventUser; count: number; kinds: Set<LiveEventKind> }>();

	for (const event of events) {
		counts[event.kind] += 1;
		if (event.kind !== "room_status") {
			if (event.kind === "super_chat" || event.kind === "gift" || event.kind === "member") {
				highlights.push(event);
			}
			if (/[?？]/.test(event.content)) questions.push(event);
			const key = `${event.user.id}\u001f${event.user.name}`;
			const entry = users.get(key);
			if (entry === undefined) {
				users.set(key, {
					user: { id: event.user.id, name: event.user.name },
					count: 1,
					kinds: new Set([event.kind]),
				});
			} else {
				entry.count += 1;
				entry.kinds.add(event.kind);
			}
		}
	}

	const maxHighlights = Math.max(1, Math.min(20, Math.trunc(options.maxHighlights ?? 8)));
	const maxQuestions = Math.max(1, Math.min(20, Math.trunc(options.maxQuestions ?? 5)));
	const maxUsers = Math.max(1, Math.min(20, Math.trunc(options.maxUsers ?? 5)));
	const maxTopics = Math.max(1, Math.min(30, Math.trunc(options.maxTopics ?? 10)));

	highlights.sort((a, b) => digestPriority(b) - digestPriority(a) || b.seq - a.seq);
	questions.sort((a, b) => b.seq - a.seq);

	const topUsers = [...users.values()]
		.sort((a, b) => b.count - a.count || compareDigestText(a.user.name, b.user.name))
		.slice(0, maxUsers)
		.map(entry => ({
			user: entry.user,
			count: entry.count,
			kinds: [...entry.kinds].sort(),
		}));

	return {
		window: {
			fromSeq: events.length > 0 ? events[0]!.seq : null,
			toSeq: events.length > 0 ? events[events.length - 1]!.seq : 0,
			count: events.length,
			reset: false,
			truncated: false,
		},
		counts,
		highlights: highlights.slice(0, maxHighlights).map(digestEvent),
		questions: questions.slice(0, maxQuestions).map(digestEvent),
		topUsers,
		topics: digestTopics(events, maxTopics),
		room,
	};
}

export interface PipelineStats {
	accepted: number;
	duplicates: number;
	invalid: number;
	blocked: number;
	rateLimited: number;
	dropped: number;
	size: number;
	maxQueueSize: number;
	cursor: number;
}

interface PipelineCounters {
	accepted: number;
	duplicates: number;
	invalid: number;
	blocked: number;
	rateLimited: number;
}

export class LiveEventPipeline {
	readonly roomId: string;
	readonly maxContentLength: number;
	readonly moderationHooks: readonly ModerationHook[];
	private readonly queue: BoundedEventQueue;
	private readonly limiter: SlidingWindowLimiter | null;
	private readonly seen = new Map<string, number>();
	private readonly dedupeWindow: number;
	private readonly maxRawBytes: number;
	private readonly maxUserNameLength: number;
	private readonly now: () => number;
	private lastSeq = 0;
	private latestRoom: RoomStatus | null = null;
	private counters: PipelineCounters = { accepted: 0, duplicates: 0, invalid: 0, blocked: 0, rateLimited: 0 };

	constructor(options: LiveEventPipelineOptions = {}) {
		this.roomId = options.roomId ?? "";
		this.maxContentLength = options.maxContentLength ?? DEFAULT_MAX_CONTENT_LENGTH;
		this.maxRawBytes = options.maxRawBytes ?? DEFAULT_MAX_RAW_BYTES;
		this.maxUserNameLength = options.maxUserNameLength ?? DEFAULT_MAX_USER_NAME_LENGTH;
		this.dedupeWindow = options.dedupeWindow ?? DEFAULT_DEDUPE_WINDOW;
		if (!Number.isInteger(this.dedupeWindow) || this.dedupeWindow < 1) {
			throw new RangeError("dedupeWindow must be a positive integer");
		}
		this.queue = new BoundedEventQueue(options.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE);
		this.limiter = options.rateLimit === false ? null : new SlidingWindowLimiter(options.rateLimit ?? DEFAULT_RATE_LIMIT);
		this.moderationHooks = options.moderationHooks ?? [];
		this.now = options.now ?? (() => Date.now());
	}

	/** Normalize one raw event with this pipeline's limits and moderation hooks. */
	normalize(raw: unknown): NormalizeResult {
		return normalizeEvent(raw, {
			roomId: this.roomId || undefined,
			now: this.now,
			maxRawBytes: this.maxRawBytes,
			maxContentLength: this.maxContentLength,
			maxUserNameLength: this.maxUserNameLength,
			moderationHooks: this.moderationHooks,
		});
	}

	ingest(raw: unknown): IngestResult {
		const normalized = this.normalize(raw);
		if (!normalized.ok) {
			if (normalized.code === "blocked") {
				this.counters.blocked += 1;
				return {
					status: "blocked",
					cursor: this.lastSeq,
					code: normalized.code,
					message: normalized.message,
				};
			}
			this.counters.invalid += 1;
			return {
				status: "invalid",
				cursor: this.lastSeq,
				code: normalized.code,
				message: normalized.message,
			};
		}

		const event = normalized.event;
		const dedupeKey = `${event.kind}\u001f${event.id}`;
		if (this.seen.has(dedupeKey)) {
			this.counters.duplicates += 1;
			return { status: "duplicate", cursor: this.lastSeq, code: "duplicate", message: "duplicate event" };
		}

		if (event.kind !== "room_status" && this.limiter) {
			const key = event.user.id || event.user.name || "@room";
			if (!this.limiter.allow(key, this.now())) {
				this.counters.rateLimited += 1;
				return {
					status: "rate_limited",
					cursor: this.lastSeq,
					code: "rate-limited",
					message: "event rate limit exceeded",
				};
			}
		}

		this.seen.set(dedupeKey, this.lastSeq + 1);
		while (this.seen.size > this.dedupeWindow) {
			const oldestKey = this.seen.keys().next().value;
			if (oldestKey === undefined) break;
			this.seen.delete(oldestKey);
		}

		const seq = ++this.lastSeq;
		const queued: QueuedEvent = { ...event, seq };
		this.queue.push(queued);
		this.counters.accepted += 1;

		if (event.kind === "room_status") {
			this.latestRoom = {
				roomId: event.roomId,
				liveStatus: event.meta.liveStatus as RoomLiveStatus,
				...(typeof event.meta.title === "string" ? { title: event.meta.title } : {}),
				...(typeof event.meta.viewerCount === "number" ? { viewerCount: event.meta.viewerCount } : {}),
				timestamp: event.timestamp,
				seq,
			};
		}

		return { status: "accepted", cursor: this.lastSeq, event: queued };
	}

	get cursor(): number {
		return this.lastSeq;
	}

	get room(): RoomStatus | null {
		return this.latestRoom;
	}

	stats(): PipelineStats {
		return {
			...this.counters,
			dropped: this.queue.dropped,
			size: this.queue.size,
			maxQueueSize: this.queue.maxSize,
			cursor: this.lastSeq,
		};
	}

	/**
	 * Return the most recent retained events with seq > since (at most `limit`,
	 * default 50). `reset` means the cursor was ahead of this pipeline; `truncated`
	 * means older retained events before the requested cursor were evicted.
	 */
	eventsSince(since?: number, limit?: number): EventWindow {
		const cursor = this.lastSeq;
		const all = this.queue.toArray();
		const normalizedSince =
			typeof since === "number" && Number.isFinite(since) && since >= 0 ? Math.floor(since) : 0;
		const reset = normalizedSince > cursor;
		const oldestSeq = all.length > 0 ? all[0].seq : undefined;
		const truncated =
			!reset &&
			normalizedSince < cursor &&
			oldestSeq !== undefined &&
			oldestSeq > normalizedSince + 1;

		const filtered: QueuedEvent[] = [];
		if (reset) {
			for (const event of all) filtered.push(event);
		} else {
			for (const event of all) {
				if (event.seq > normalizedSince) filtered.push(event);
			}
		}

		const cappedLimit =
			typeof limit === "number" && Number.isFinite(limit) && limit > 0
				? Math.min(Math.floor(limit), this.queue.maxSize)
				: Math.min(DEFAULT_EVENT_LIMIT, this.queue.maxSize);
		const events =
			filtered.length > cappedLimit ? filtered.slice(filtered.length - cappedLimit) : filtered;
		return { cursor, events, reset, truncated };
	}

	/** Build a bounded digest of retained events and the latest room state. */
	digest(options: LiveDigestOptions = {}): LiveDigest {
		const window = this.eventsSince(options.since, options.limit ?? DEFAULT_EVENT_LIMIT);
		const digest = buildLiveDigest(window.events, options, this.latestRoom);
		return {
			...digest,
			window: {
				...digest.window,
				reset: window.reset,
				truncated: window.truncated,
			},
		};
	}

	clear(): void {
		this.queue.clear();
		this.seen.clear();
		this.limiter?.clear();
		this.lastSeq = 0;
		this.latestRoom = null;
		this.counters = { accepted: 0, duplicates: 0, invalid: 0, blocked: 0, rateLimited: 0 };
	}
}

// ============================================================================
// Outbound send/reply (grant-gated)
// ============================================================================

export interface OutboundRequest {
	mode: "reply" | "danmaku";
	content: string;
	replyTo?: string;
}

export type OutboundErrorCode = "invalid-mode" | "empty" | "too-long" | "invalid-reply-to" | "blocked";

export type OutboundValidation =
	| { ok: true; request: OutboundRequest; redacted: boolean }
	| { ok: false; code: OutboundErrorCode; message: string };

export interface OutboundPolicy {
	maxLength?: number;
	moderationHooks?: readonly ModerationHook[];
}

/** Validate and moderate an outbound message before it can be dispatched. */
export function validateOutboundRequest(
	input: Record<string, unknown>,
	policy: OutboundPolicy = {},
	context: { roomId?: string } = {},
): OutboundValidation {
	const modeRaw = typeof input.mode === "string" ? input.mode.trim().toLowerCase() : "";
	if (modeRaw !== "reply" && modeRaw !== "danmaku") {
		return { ok: false, code: "invalid-mode", message: "mode must be reply or danmaku" };
	}
	const mode = modeRaw;
	if (typeof input.content !== "string") {
		return { ok: false, code: "empty", message: "content must be a non-empty string" };
	}
	let content = cleanText(input.content);
	if (!content) return { ok: false, code: "empty", message: "content must be a non-empty string" };
	const maxLength = policy.maxLength ?? DEFAULT_MAX_CONTENT_LENGTH;
	if (content.length > maxLength) {
		return { ok: false, code: "too-long", message: `content exceeds ${maxLength} characters` };
	}

	const replyRaw = input.replyTo ?? input.reply_to;
	let replyTo: string | undefined;
	if (replyRaw !== undefined && replyRaw !== null) {
		if (typeof replyRaw === "number" && Number.isFinite(replyRaw)) {
			replyTo = String(replyRaw);
		} else if (typeof replyRaw === "string") {
			replyTo = cleanText(replyRaw) || undefined;
		} else {
			return { ok: false, code: "invalid-reply-to", message: "replyTo is invalid" };
		}
		if (replyTo !== undefined && (replyTo.length > 128 || !REPLY_TO_PATTERN.test(replyTo))) {
			return { ok: false, code: "invalid-reply-to", message: "replyTo is invalid" };
		}
	}

	let redacted = false;
	for (const hook of policy.moderationHooks ?? []) {
		let decision: ModerationDecision | void;
		try {
			decision = hook({
				direction: "outbound",
				kind: mode,
				roomId: context.roomId ?? "",
				user: "",
				content,
			});
		} catch {
			return { ok: false, code: "blocked", message: "outbound content blocked by moderation hook failure" };
		}
		if (!decision || decision.action === "allow") continue;
		if (decision.action === "block") {
			return {
				ok: false,
				code: "blocked",
				message: `outbound content blocked by moderation: ${decision.reason ?? "blocked"}`,
			};
		}
		if (decision.action === "redact") {
			const replacement = cleanText(decision.replacement ?? DEFAULT_REDACTED_TEXT) || DEFAULT_REDACTED_TEXT;
			content = replacement.slice(0, maxLength);
			redacted = true;
		}
	}

	const request: OutboundRequest = {
		mode,
		content,
		...(replyTo !== undefined ? { replyTo } : {}),
	};
	return { ok: true, request, redacted };
}

export type GrantChecker = (scope: string) => boolean | Promise<boolean>;
export type HostGrantSource = readonly string[] | GrantChecker | undefined;

/** Normalize a Host-supplied grant list or callback; absent means no grants. */
export function createGrantChecker(source: HostGrantSource): GrantChecker {
	if (!source) return () => false;
	if (typeof source === "function") return source;
	const granted = new Set(source.map(scope => scope.trim()).filter(Boolean));
	return scope => granted.has(scope);
}

export interface SendReceipt {
	id?: string;
	timestamp?: number;
}

/**
 * Host connector callbacks. The plugin never opens sockets or reads credentials
 * itself; the Host adapter supplies events and performs granted outbound sends.
 */
export interface BilibiliConnectorAdapter {
	hasGrant?(scope: string): boolean | Promise<boolean>;
	subscribe?(onEvent: (raw: unknown) => void): (() => void) | void;
	sendReply?(request: OutboundRequest, context: { roomId: string }): SendReceipt | Promise<SendReceipt> | void;
	sendDanmaku?(request: OutboundRequest, context: { roomId: string }): SendReceipt | Promise<SendReceipt> | void;
}

/**
 * The send/reply gate. Allowed only when a Host-supplied source explicitly
 * grants `external.send`: either the direct Host grant source or the Host
 * adapter's `hasGrant` callback. Failures fail closed.
 */
export async function hasSendGrant(
	adapter: BilibiliConnectorAdapter | undefined,
	hostGrants: HostGrantSource,
): Promise<boolean> {
	if (hostGrants !== undefined) {
		try {
			if ((await createGrantChecker(hostGrants)(SEND_GRANT)) === true) return true;
		} catch {
			return false;
		}
	}
	if (adapter?.hasGrant) {
		try {
			return (await adapter.hasGrant(SEND_GRANT)) === true;
		} catch {
			return false;
		}
	}
	return false;
}

function sanitizeReceipt(value: unknown): SendReceipt {
	if (!isRecord(value)) return {};
	const receipt: SendReceipt = {};
	const id = value.id;
	if (typeof id === "string") {
		const cleaned = cleanText(id).slice(0, 128);
		if (cleaned) receipt.id = cleaned;
	} else if (typeof id === "number" && Number.isFinite(id)) {
		receipt.id = String(id);
	}
	const timestamp = value.timestamp;
	if (typeof timestamp === "number" && Number.isFinite(timestamp) && timestamp > 0) {
		receipt.timestamp = Math.round(timestamp);
	}
	return receipt;
}

export interface SendOutcome {
	ok: boolean;
	denied?: boolean;
	code?: "grant-required" | "connector-unavailable" | OutboundErrorCode | "send-failed";
	requiredGrant?: string;
	mode?: "reply" | "danmaku";
	redacted?: boolean;
	receipt?: SendReceipt;
	message?: string;
}

export interface DispatchDeps {
	adapter?: BilibiliConnectorAdapter;
	hostGrants?: HostGrantSource;
	roomId?: string;
	moderationHooks?: readonly ModerationHook[];
	maxContentLength?: number;
}

/**
 * Explicitly grant-gated outbound send/reply. The grant check happens first
 * and only uses Host-supplied sources; tool arguments/prompt text cannot grant
 * anything. Only whitelisted receipt fields are returned.
 */
export async function dispatchSendRequest(input: unknown, deps: DispatchDeps = {}): Promise<SendOutcome> {
	const granted = await hasSendGrant(deps.adapter, deps.hostGrants);
	if (!granted) {
		return {
			ok: false,
			denied: true,
			code: "grant-required",
			requiredGrant: SEND_GRANT,
			message: `external sending requires the Host ${SEND_GRANT} grant`,
		};
	}

	const record = isRecord(input) ? input : {};
	const validation = validateOutboundRequest(
		record,
		{ maxLength: deps.maxContentLength, moderationHooks: deps.moderationHooks },
		{ roomId: deps.roomId ?? "" },
	);
	if (!validation.ok) return { ok: false, code: validation.code, message: validation.message };

	const adapter = deps.adapter;
	if (!adapter) {
		return { ok: false, code: "connector-unavailable", message: "no Host connector adapter is available" };
	}
	const method = validation.request.mode === "reply" ? adapter.sendReply : adapter.sendDanmaku;
	if (typeof method !== "function") {
		return {
			ok: false,
			code: "connector-unavailable",
			message: `Host connector adapter cannot send ${validation.request.mode}`,
		};
	}

	let rawReceipt: unknown;
	try {
		rawReceipt = await method.call(adapter, validation.request, { roomId: deps.roomId ?? "" });
	} catch {
		return { ok: false, code: "send-failed", message: "Host connector adapter failed to send" };
	}
	return {
		ok: true,
		mode: validation.request.mode,
		redacted: validation.redacted,
		receipt: sanitizeReceipt(rawReceipt),
	};
}
