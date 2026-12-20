/** Pure, deterministic stream director state machine (no I/O, injectable clock). */
import { validateCues } from "./cues.ts";
import { moderateEvent, normalizeAudienceEvent, summarizeEvent } from "./moderation.ts";
import { recallWithHook, type MemoryRecallHook, type RecallSummary } from "./recall.ts";
import { DEFAULT_RULES, type ReactionRule } from "./rules.ts";
import { cleanInline, isFiniteNumber, isPlainObject, truncate } from "./text.ts";
import {
	DEFAULT_LIMITS,
	DEFAULT_MODERATION_POLICY,
	MAX_VOICE_TEXT_LENGTH,
	type ActionCue,
	type AudienceDecision,
	type AudienceEvent,
	type DirectorErrorCode,
	type DirectorResult,
	type DirectorStatus,
	type EscalationNotice,
	type ModerationHook,
	type ModerationPolicy,
	type OutboundIntent,
	type PersonaProfile,
	type StreamLimits,
	type StreamSegment,
	type StreamStatus,
} from "./types.ts";

export const DEFAULT_PERSONA: PersonaProfile = {
	name: "Stream Host",
	tone: "warm, playful, concise",
	boundaries: [
		"Never promise money, rewards, or special treatment.",
		"Never share credentials, stream keys, or account details.",
		"Keep reactions safe and escalate abuse to the Host.",
	],
};

export interface StreamDirectorOptions {
	now?: () => number;
	persona?: Partial<PersonaProfile> | null;
	moderation?: Partial<ModerationPolicy> | null;
	moderationHook?: ModerationHook | null;
	limits?: Partial<StreamLimits> | null;
	rules?: readonly ReactionRule[];
}

export interface PlanInput {
	goal?: unknown;
	segments?: unknown;
	persona?: unknown;
	memoryHook?: MemoryRecallHook;
	memoryQuery?: unknown;
}

export interface IngestOptions {
	memoryHook?: MemoryRecallHook;
	memoryQuery?: unknown;
	outbound?: boolean;
}

const SEGMENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;
const MAX_GOAL_LENGTH = 200;
const MAX_PERSONA_NAME_LENGTH = 40;
const MAX_PERSONA_TONE_LENGTH = 80;
const MAX_PERSONA_BOUNDARIES = 6;
const MAX_PERSONA_BOUNDARY_LENGTH = 120;
const MAX_SEGMENT_TITLE_LENGTH = 80;
const MAX_SEGMENT_GOAL_LENGTH = 240;
const WINDOW_MS = 60_000;
const DEDUPE_WINDOW_MS = 60_000;
const MAX_DEDUPE_ENTRIES = 512;
const MAX_VIOLATION_ENTRIES = 50;
const MAX_VIOLATION_USERS = 256;

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
	if (!isFiniteNumber(value)) return fallback;
	return Math.min(max, Math.max(min, Math.trunc(value)));
}

function resolveLimits(partial: Partial<StreamLimits> | null | undefined): StreamLimits {
	if (!partial || !isPlainObject(partial)) return { ...DEFAULT_LIMITS };
	return {
		maxReactionsPerMinute: clampInt(
			partial.maxReactionsPerMinute,
			DEFAULT_LIMITS.maxReactionsPerMinute,
			1,
			240,
		),
		maxVoiceCuesPerMinute: clampInt(partial.maxVoiceCuesPerMinute, DEFAULT_LIMITS.maxVoiceCuesPerMinute, 0, 120),
		maxOutboundPerSession: clampInt(partial.maxOutboundPerSession, DEFAULT_LIMITS.maxOutboundPerSession, 0, 120),
		maxSegments: clampInt(partial.maxSegments, DEFAULT_LIMITS.maxSegments, 1, 32),
		userCooldownMs: clampInt(partial.userCooldownMs, DEFAULT_LIMITS.userCooldownMs, 0, 60_000),
	};
}

function resolveModeration(partial: Partial<ModerationPolicy> | null | undefined): ModerationPolicy {
	if (!partial || !isPlainObject(partial)) {
		return { ...DEFAULT_MODERATION_POLICY, blockedKeywords: [...DEFAULT_MODERATION_POLICY.blockedKeywords] };
	}
	let blockedKeywords: string[] = [...DEFAULT_MODERATION_POLICY.blockedKeywords];
	if (Array.isArray(partial.blockedKeywords)) {
		blockedKeywords = [];
		for (const keyword of partial.blockedKeywords) {
			if (typeof keyword !== "string") continue;
			const cleaned = truncate(cleanInline(keyword), 64);
			if (cleaned) blockedKeywords.push(cleaned);
			if (blockedKeywords.length >= 100) break;
		}
	}
	return {
		blockedKeywords,
		allowLinks: typeof partial.allowLinks === "boolean" ? partial.allowLinks : DEFAULT_MODERATION_POLICY.allowLinks,
		maxContentLength: clampInt(partial.maxContentLength, DEFAULT_MODERATION_POLICY.maxContentLength, 1, 4000),
		escalationThreshold: clampInt(
			partial.escalationThreshold,
			DEFAULT_MODERATION_POLICY.escalationThreshold,
			1,
			100,
		),
		escalationWindowMs: clampInt(
			partial.escalationWindowMs,
			DEFAULT_MODERATION_POLICY.escalationWindowMs,
			1000,
			3_600_000,
		),
		autoSafeModeOnEscalation:
			typeof partial.autoSafeModeOnEscalation === "boolean"
				? partial.autoSafeModeOnEscalation
				: DEFAULT_MODERATION_POLICY.autoSafeModeOnEscalation,
	};
}

function resolvePersona(partial: Partial<PersonaProfile> | null | undefined): PersonaProfile {
	const base: PersonaProfile = { ...DEFAULT_PERSONA, boundaries: [...DEFAULT_PERSONA.boundaries] };
	if (!partial || !isPlainObject(partial)) return base;
	const name = typeof partial.name === "string" ? truncate(cleanInline(partial.name), MAX_PERSONA_NAME_LENGTH) : "";
	const tone = typeof partial.tone === "string" ? truncate(cleanInline(partial.tone), MAX_PERSONA_TONE_LENGTH) : "";
	let boundaries = base.boundaries;
	if (Array.isArray(partial.boundaries)) {
		const cleaned: string[] = [];
		for (const entry of partial.boundaries) {
			if (typeof entry !== "string") continue;
			const text = truncate(cleanInline(entry), MAX_PERSONA_BOUNDARY_LENGTH);
			if (text) cleaned.push(text);
			if (cleaned.length >= MAX_PERSONA_BOUNDARIES) break;
		}
		if (cleaned.length > 0) boundaries = cleaned;
	}
	return { name: name || base.name, tone: tone || base.tone, boundaries };
}

function failure(code: DirectorErrorCode, message: string, status: DirectorStatus): DirectorResult {
	return { ok: false, code, message, status };
}

function emptyDecision(action: AudienceDecision["action"], reason: string, message: string, timestamp: number): AudienceDecision {
	return { action, reason, message, cues: [], rejectedCues: [], warnings: [], timestamp };
}

export class StreamDirector {
	private status: StreamStatus = "idle";
	private goal = "";
	private persona: PersonaProfile;
	private segments: StreamSegment[] = [];
	private currentSegmentId: string | null = null;
	private safeMode: { active: boolean; reason: string | null; since: number | null } = {
		active: false,
		reason: null,
		since: null,
	};
	private readonly limits: StreamLimits;
	private readonly moderationPolicy: ModerationPolicy;
	private readonly moderationHook?: ModerationHook;
	private readonly rules: readonly ReactionRule[];
	private readonly nowFn: () => number;
	private lastRuleAt = new Map<string, number>();
	private lastUserAt = new Map<string, number>();
	private reactionTimes: number[] = [];
	private voiceTimes: number[] = [];
	private outboundUsed = 0;
	private seenEventIds = new Map<string, number>();
	private violations = new Map<string, number[]>();
	private lastRecall: RecallSummary | null = null;
	private counters = {
		eventsSeen: 0,
		eventsInvalid: 0,
		eventsBlocked: 0,
		eventsEscalated: 0,
		eventsDuplicate: 0,
		reactions: 0,
		suppressed: 0,
	};

	constructor(options: StreamDirectorOptions = {}) {
		this.nowFn =
			typeof options.now === "function"
				? options.now
				: () => Date.now();
		this.persona = resolvePersona(options.persona);
		this.limits = resolveLimits(options.limits);
		this.moderationPolicy = resolveModeration(options.moderation);
		this.moderationHook = typeof options.moderationHook === "function" ? options.moderationHook : undefined;
		this.rules = options.rules && options.rules.length > 0 ? options.rules : DEFAULT_RULES;
	}

	/** Monotonic-ish injected clock; falls back to Date.now only if the host clock is malformed. */
	private nowMs(): number {
		const value = this.nowFn();
		return isFiniteNumber(value) && value >= 0 ? value : Date.now();
	}

	private pruneWindow(times: number[], now: number): void {
		let cut = 0;
		while (cut < times.length && now - times[cut] >= WINDOW_MS) cut += 1;
		if (cut > 0) times.splice(0, cut);
	}

	private pruneDedupe(now: number): void {
		for (const [id, expiresAt] of this.seenEventIds) {
			if (expiresAt <= now) this.seenEventIds.delete(id);
			else break;
		}
	}

	private ensureActiveSegment(): void {
		if (this.currentSegmentId !== null) {
			const current = this.segments.find(
				segment => segment.id === this.currentSegmentId && segment.status === "active",
			);
			if (current) return;
		}
		const next = this.segments.find(segment => segment.status === "pending");
		if (next) {
			next.status = "active";
			this.currentSegmentId = next.id;
		} else {
			this.currentSegmentId = null;
		}
	}

	private resetSessionRuntime(): void {
		this.counters = {
			eventsSeen: 0,
			eventsInvalid: 0,
			eventsBlocked: 0,
			eventsEscalated: 0,
			eventsDuplicate: 0,
			reactions: 0,
			suppressed: 0,
		};
		this.lastRuleAt = new Map<string, number>();
		this.lastUserAt = new Map<string, number>();
		this.reactionTimes = [];
		this.voiceTimes = [];
		this.outboundUsed = 0;
		this.seenEventIds = new Map<string, number>();
		this.violations = new Map<string, number[]>();
		for (const segment of this.segments) segment.status = "pending";
		this.currentSegmentId = null;
	}

	private recordViolation(userKey: string, now: number): number {
		const existing = this.violations.get(userKey) ?? [];
		const windowStart = now - this.moderationPolicy.escalationWindowMs;
		const fresh = existing.filter(timestamp => timestamp >= windowStart);
		fresh.push(now);
		if (fresh.length > MAX_VIOLATION_ENTRIES) fresh.splice(0, fresh.length - MAX_VIOLATION_ENTRIES);
		this.violations.delete(userKey);
		this.violations.set(userKey, fresh);
		while (this.violations.size > MAX_VIOLATION_USERS) {
			const oldestKey = this.violations.keys().next().value;
			if (oldestKey === undefined) break;
			this.violations.delete(oldestKey);
		}
		return fresh.length;
	}

	recall(query: unknown, hook?: MemoryRecallHook): RecallSummary {
		const summary = recallWithHook(query, hook);
		this.lastRecall = summary;
		return summary;
	}

	plan(input: PlanInput): DirectorResult {
		const now = this.nowMs();
		if (this.status === "live" || this.status === "safe_mode") {
			return failure("invalid_state", "Stream plan cannot change while live or in safe mode.", this.getStatus());
		}
		if (!isPlainObject(input)) {
			return failure("empty_plan", "Plan input must be an object.", this.getStatus());
		}
		const hasGoal = input.goal !== undefined;
		const hasSegments = input.segments !== undefined;
		const hasPersona = input.persona !== undefined;
		if (!hasGoal && !hasSegments && !hasPersona) {
			return failure("empty_plan", "Provide a goal, segments, or persona.", this.getStatus());
		}

		let nextGoal: string | undefined;
		if (hasGoal) {
			if (typeof input.goal !== "string") {
				return failure("invalid_goal", "Stream goal must be a string.", this.getStatus());
			}
			const cleaned = cleanInline(input.goal);
			if (!cleaned || cleaned.length > MAX_GOAL_LENGTH) {
				return failure(
					"invalid_goal",
					`Stream goal must be 1..${MAX_GOAL_LENGTH} characters.`,
					this.getStatus(),
				);
			}
			nextGoal = cleaned;
		}

		let nextPersona: PersonaProfile | undefined;
		if (hasPersona) {
			const parsed = this.parsePersonaUpdate(input.persona);
			if (!parsed.ok) return failure("invalid_persona", parsed.message, this.getStatus());
			nextPersona = parsed.persona;
		}

		let nextSegments: StreamSegment[] | undefined;
		if (hasSegments) {
			const parsed = this.parseSegments(input.segments);
			if (!parsed.ok) return failure("invalid_segments", parsed.message, this.getStatus());
			nextSegments = parsed.segments;
		}

		if (nextGoal !== undefined) this.goal = nextGoal;
		if (nextPersona !== undefined) this.persona = nextPersona;
		if (nextSegments !== undefined) {
			this.segments = nextSegments;
			this.currentSegmentId = null;
		}

		const query = input.memoryQuery !== undefined ? input.memoryQuery : this.goal;
		const recall = recallWithHook(query, input.memoryHook);
		if (recall.query) this.lastRecall = recall;
		return { ok: true, status: this.getStatus(), recall };
	}

	private parsePersonaUpdate(raw: unknown): { ok: true; persona: PersonaProfile } | { ok: false; message: string } {
		if (!isPlainObject(raw)) return { ok: false, message: "Persona must be an object." };
		const allowed: Record<string, true> = { name: true, tone: true, boundaries: true };
		for (const key of Object.keys(raw)) {
			if (!Object.prototype.hasOwnProperty.call(allowed, key)) {
				return { ok: false, message: `Unexpected persona field "${key}".` };
			}
		}
		if (raw.name === undefined && raw.tone === undefined && raw.boundaries === undefined) {
			return { ok: false, message: "Persona needs at least one of name, tone, or boundaries." };
		}
		let name = this.persona.name;
		if (raw.name !== undefined) {
			if (typeof raw.name !== "string") return { ok: false, message: "Persona name must be a string." };
			const cleaned = cleanInline(raw.name);
			if (!cleaned || cleaned.length > MAX_PERSONA_NAME_LENGTH) {
				return { ok: false, message: `Persona name must be 1..${MAX_PERSONA_NAME_LENGTH} characters.` };
			}
			name = cleaned;
		}
		let tone = this.persona.tone;
		if (raw.tone !== undefined) {
			if (typeof raw.tone !== "string") return { ok: false, message: "Persona tone must be a string." };
			const cleaned = cleanInline(raw.tone);
			if (!cleaned || cleaned.length > MAX_PERSONA_TONE_LENGTH) {
				return { ok: false, message: `Persona tone must be 1..${MAX_PERSONA_TONE_LENGTH} characters.` };
			}
			tone = cleaned;
		}
		let boundaries = [...this.persona.boundaries];
		if (raw.boundaries !== undefined) {
			if (!Array.isArray(raw.boundaries)) return { ok: false, message: "Persona boundaries must be an array." };
			if (raw.boundaries.length > MAX_PERSONA_BOUNDARIES) {
				return { ok: false, message: `At most ${MAX_PERSONA_BOUNDARIES} persona boundaries are allowed.` };
			}
			const parsed: string[] = [];
			for (const entry of raw.boundaries) {
				if (typeof entry !== "string") return { ok: false, message: "Persona boundaries must be strings." };
				const cleaned = cleanInline(entry);
				if (!cleaned || cleaned.length > MAX_PERSONA_BOUNDARY_LENGTH) {
					return { ok: false, message: "Persona boundary is empty or too long." };
				}
				parsed.push(cleaned);
			}
			boundaries = parsed;
		}
		return { ok: true, persona: { name, tone, boundaries } };
	}

	private parseSegments(raw: unknown): { ok: true; segments: StreamSegment[] } | { ok: false; message: string } {
		if (!Array.isArray(raw)) return { ok: false, message: "Segments must be an array." };
		if (raw.length > this.limits.maxSegments) {
			return { ok: false, message: `At most ${this.limits.maxSegments} segments are allowed.` };
		}
		const segments: StreamSegment[] = [];
		const ids = new Set<string>();
		for (let index = 0; index < raw.length; index += 1) {
			const entry = raw[index];
			if (!isPlainObject(entry)) return { ok: false, message: `Segment ${index + 1} must be an object.` };
			const allowed: Record<string, true> = { id: true, title: true, goal: true, durationMinutes: true };
			for (const key of Object.keys(entry)) {
				if (!Object.prototype.hasOwnProperty.call(allowed, key)) {
					return { ok: false, message: `Segment ${index + 1} has unexpected field "${key}".` };
				}
			}
			if (typeof entry.title !== "string") {
				return { ok: false, message: `Segment ${index + 1} needs a title.` };
			}
			const title = cleanInline(entry.title);
			if (!title || title.length > MAX_SEGMENT_TITLE_LENGTH) {
				return { ok: false, message: `Segment ${index + 1} title must be 1..${MAX_SEGMENT_TITLE_LENGTH} characters.` };
			}
			let goal = "";
			if (entry.goal !== undefined) {
				if (typeof entry.goal !== "string") return { ok: false, message: `Segment ${index + 1} goal must be a string.` };
				goal = cleanInline(entry.goal);
				if (goal.length > MAX_SEGMENT_GOAL_LENGTH) {
					return { ok: false, message: `Segment ${index + 1} goal is too long.` };
				}
			}
			let durationMinutes = 10;
			if (entry.durationMinutes !== undefined) {
				if (!isFiniteNumber(entry.durationMinutes) || entry.durationMinutes < 1 || entry.durationMinutes > 240) {
					return { ok: false, message: `Segment ${index + 1} durationMinutes must be 1..240.` };
				}
				durationMinutes = entry.durationMinutes;
			}
			let id = `seg-${index + 1}`;
			if (entry.id !== undefined) {
				if (typeof entry.id !== "string") return { ok: false, message: `Segment ${index + 1} id must be a string.` };
				const cleanedId = entry.id.trim();
				if (!SEGMENT_ID_PATTERN.test(cleanedId)) {
					return { ok: false, message: `Segment ${index + 1} id is invalid.` };
				}
				id = cleanedId;
			}
			if (ids.has(id)) return { ok: false, message: `Duplicate segment id "${id}".` };
			ids.add(id);
			segments.push({ id, title, goal, durationMinutes, status: "pending" });
		}
		return { ok: true, segments };
	}

	start(): DirectorResult {
		if (this.status === "live") {
			return failure("invalid_state", "Stream is already live.", this.getStatus());
		}
		if (this.status === "paused") {
			return failure("invalid_state", "Stream is paused; resume instead of starting again.", this.getStatus());
		}
		if (this.status === "safe_mode") {
			return failure("invalid_state", "Exit safe mode before starting the stream.", this.getStatus());
		}
		this.resetSessionRuntime();
		this.status = "live";
		this.safeMode = { active: false, reason: null, since: null };
		this.ensureActiveSegment();
		return { ok: true, status: this.getStatus() };
	}

	pause(): DirectorResult {
		if (this.status !== "live") {
			return failure("invalid_state", "Only a live stream can be paused.", this.getStatus());
		}
		this.status = "paused";
		return { ok: true, status: this.getStatus() };
	}

	resume(): DirectorResult {
		if (this.status !== "paused") {
			return failure("invalid_state", "Only a paused stream can be resumed.", this.getStatus());
		}
		this.status = "live";
		this.ensureActiveSegment();
		return { ok: true, status: this.getStatus() };
	}

	stop(): DirectorResult {
		this.status = "stopped";
		this.safeMode = { active: false, reason: null, since: null };
		return { ok: true, status: this.getStatus() };
	}

	enterSafeMode(reason?: unknown): DirectorResult {
		if (this.status === "safe_mode") {
			return { ok: true, status: this.getStatus() };
		}
		const cleaned = typeof reason === "string" ? truncate(cleanInline(reason), 200) : "";
		this.status = "safe_mode";
		this.safeMode = { active: true, reason: cleaned || "operator_requested", since: this.nowMs() };
		return { ok: true, status: this.getStatus() };
	}

	exitSafeMode(): DirectorResult {
		if (this.status !== "safe_mode") {
			return failure("invalid_state", "Safe mode is not active.", this.getStatus());
		}
		this.status = "paused";
		this.safeMode = { active: false, reason: null, since: null };
		return { ok: true, status: this.getStatus() };
	}

	nextSegment(): DirectorResult {
		if (this.status !== "live" && this.status !== "paused") {
			return failure("invalid_state", "Segments advance only while live or paused.", this.getStatus());
		}
		if (this.segments.length === 0) {
			return failure("no_segments", "No stream segments are planned yet.", this.getStatus());
		}
		const activeIndex = this.segments.findIndex(
			segment => segment.id === this.currentSegmentId && segment.status === "active",
		);
		if (activeIndex >= 0) this.segments[activeIndex].status = "done";
		const next = this.segments.find(segment => segment.status === "pending");
		if (next) {
			next.status = "active";
			this.currentSegmentId = next.id;
		} else {
			this.currentSegmentId = null;
		}
		return { ok: true, status: this.getStatus() };
	}

	ingestAudienceEvent(raw: unknown, options: IngestOptions = {}): AudienceDecision {
		const now = this.nowMs();
		this.counters.eventsSeen += 1;
		const normalized = normalizeAudienceEvent(raw, { now });
		if (!normalized.ok) {
			this.counters.eventsInvalid += 1;
			return emptyDecision("invalid", normalized.code, normalized.message, now);
		}
		const event = normalized.event;
		const summary = summarizeEvent(event, true);

		if (this.status !== "live") {
			if (this.status === "safe_mode") {
				this.counters.suppressed += 1;
				const decision = emptyDecision("suppressed", "safe_mode", "Audience reactions are suppressed in safe mode.", now);
				decision.event = summary;
				return decision;
			}
			const decision = emptyDecision("ignore", "stream_not_live", "Audience events are ignored while the stream is not live.", now);
			decision.event = summary;
			return decision;
		}

		if (event.kind === "room_status") {
			const decision = emptyDecision("ignore", "system_event", "Room status events do not trigger reactions.", now);
			decision.event = summary;
			return decision;
		}

		if (event.id) {
			this.pruneDedupe(now);
			if (this.seenEventIds.has(event.id)) {
				this.counters.eventsDuplicate += 1;
				const decision = emptyDecision("duplicate", "duplicate_event", "Duplicate audience event ignored.", now);
				decision.event = summary;
				return decision;
			}
			this.seenEventIds.set(event.id, now + DEDUPE_WINDOW_MS);
			while (this.seenEventIds.size > MAX_DEDUPE_ENTRIES) {
				const oldest = this.seenEventIds.keys().next().value;
				if (oldest === undefined) break;
				this.seenEventIds.delete(oldest);
			}
		}

		const moderation = moderateEvent(event, this.moderationPolicy, this.moderationHook);
		if (moderation.blocked) {
			const userKey = this.userKey(event);
			const count = this.recordViolation(userKey, now);
			const blockedSummary = summarizeEvent(event, false);
			if (count >= this.moderationPolicy.escalationThreshold) {
				this.counters.eventsEscalated += 1;
				const autoSafeMode = this.moderationPolicy.autoSafeModeOnEscalation;
				const escalation: EscalationNotice = {
					userKey,
					count,
					reasons: [...moderation.reasons],
					requiresHostReview: true,
					autoSafeMode,
				};
				const warnings: string[] = [];
				if (autoSafeMode) {
					this.status = "safe_mode";
					this.safeMode = { active: true, reason: "moderation_escalation", since: now };
					warnings.push("auto_safe_mode_enabled");
				}
				const decision = emptyDecision(
					"escalate",
					"moderation_escalation",
					"Repeated moderation violations require Host review.",
					now,
				);
				decision.event = blockedSummary;
				decision.moderation = moderation;
				decision.escalation = escalation;
				decision.warnings = warnings;
				return decision;
			}
			this.counters.eventsBlocked += 1;
			const decision = emptyDecision(
				"block",
				moderation.reasons[0] ?? "moderation_blocked",
				"Audience event blocked by moderation.",
				now,
			);
			decision.event = blockedSummary;
			decision.moderation = moderation;
			return decision;
		}

		const rule = this.rules.find(candidate => candidate.match(event, this.persona));
		if (!rule) {
			const decision = emptyDecision("ignore", "no_matching_rule", "No reaction rule matched the audience event.", now);
			decision.event = summary;
			decision.moderation = moderation;
			return decision;
		}

		const userKey = this.userKey(event);
		const lastRule = this.lastRuleAt.get(rule.id);
		if (lastRule !== undefined && now - lastRule < rule.cooldownMs) {
			this.counters.suppressed += 1;
			const decision = emptyDecision("suppressed", "cooldown", "Reaction rule is cooling down.", now);
			decision.event = summary;
			decision.ruleId = rule.id;
			decision.warnings = [`retry_after_ms:${rule.cooldownMs - (now - lastRule)}`];
			return decision;
		}
		const lastUser = this.lastUserAt.get(userKey);
		if (lastUser !== undefined && now - lastUser < this.limits.userCooldownMs) {
			this.counters.suppressed += 1;
			const decision = emptyDecision("suppressed", "user_cooldown", "This viewer is cooling down.", now);
			decision.event = summary;
			decision.ruleId = rule.id;
			decision.warnings = [`retry_after_ms:${this.limits.userCooldownMs - (now - lastUser)}`];
			return decision;
		}

		this.pruneWindow(this.reactionTimes, now);
		if (this.reactionTimes.length >= this.limits.maxReactionsPerMinute) {
			this.counters.suppressed += 1;
			const decision = emptyDecision(
				"suppressed",
				"reaction_budget_exhausted",
				"Reaction budget for this minute is exhausted.",
				now,
			);
			decision.event = summary;
			decision.ruleId = rule.id;
			decision.warnings = [`retry_after_ms:${Math.max(0, (this.reactionTimes[0] ?? now) + WINDOW_MS - now)}`];
			return decision;
		}

		const built = rule.build(event, this.persona);
		const validated = validateCues(built.cues);
		const warnings: string[] = [];
		if (validated.rejected.length > 0) warnings.push("cues_rejected");
		this.pruneWindow(this.voiceTimes, now);
		let voiceCapacity = Math.max(0, this.limits.maxVoiceCuesPerMinute - this.voiceTimes.length);
		const cues: ActionCue[] = [];
		for (const cue of validated.cues) {
			if (cue.kind === "voice") {
				if (voiceCapacity <= 0) {
					if (!warnings.includes("voice_budget_exhausted")) warnings.push("voice_budget_exhausted");
					continue;
				}
				voiceCapacity -= 1;
			}
			cues.push(cue);
		}

		let outbound: OutboundIntent | undefined;
		if (options.outbound === true && typeof built.outboundText === "string" && built.outboundText.trim()) {
			if (this.outboundUsed >= this.limits.maxOutboundPerSession) {
				if (!warnings.includes("outbound_budget_exhausted")) warnings.push("outbound_budget_exhausted");
			} else {
				const text = truncate(cleanInline(built.outboundText), MAX_VOICE_TEXT_LENGTH);
				if (text) {
					outbound = {
						text,
						...(event.id ? { eventId: event.id } : {}),
						user: event.user.name,
					};
					this.outboundUsed += 1;
				}
			}
		}

		this.reactionTimes.push(now);
		for (const cue of cues) {
			if (cue.kind === "voice") this.voiceTimes.push(now);
		}
		this.lastRuleAt.set(rule.id, now);
		this.lastUserAt.set(userKey, now);
		this.counters.reactions += 1;

		const recallQuery =
			options.memoryQuery !== undefined ? options.memoryQuery : `${event.user.name}: ${event.content}`;
		const recall = recallWithHook(recallQuery, options.memoryHook);
		this.lastRecall = recall;

		const decision: AudienceDecision = {
			action: "react",
			reason: "rule_matched",
			message: "Audience event matched a reaction rule.",
			ruleId: rule.id,
			event: summary,
			moderation,
			cues,
			rejectedCues: validated.rejected,
			...(outbound ? { outbound } : {}),
			recall,
			warnings,
			timestamp: now,
		};
		return decision;
	}

	private userKey(event: AudienceEvent): string {
		const id = truncate(cleanInline(event.user.id), 64).toLowerCase();
		const name = truncate(cleanInline(event.user.name), 64).toLowerCase();
		return id ? `id:${id}` : `name:${name}`;
	}

	getStatus(): DirectorStatus {
		const now = this.nowMs();
		this.pruneWindow(this.reactionTimes, now);
		this.pruneWindow(this.voiceTimes, now);
		const current = this.segments.find(segment => segment.id === this.currentSegmentId) ?? null;
		return {
			status: this.status,
			goal: this.goal,
			persona: { name: this.persona.name, tone: this.persona.tone, boundaries: [...this.persona.boundaries] },
			plan: {
				segments: this.segments.map(segment => ({ ...segment })),
				currentSegmentId: this.currentSegmentId,
				currentSegment: current ? { ...current } : null,
			},
			safeMode: { ...this.safeMode },
			limits: { ...this.limits },
			moderation: {
				blockedKeywordCount: this.moderationPolicy.blockedKeywords.length,
				allowLinks: this.moderationPolicy.allowLinks,
				maxContentLength: this.moderationPolicy.maxContentLength,
				escalationThreshold: this.moderationPolicy.escalationThreshold,
				escalationWindowMs: this.moderationPolicy.escalationWindowMs,
				autoSafeModeOnEscalation: this.moderationPolicy.autoSafeModeOnEscalation,
			},
			budgets: {
				reactionsLastMinute: this.reactionTimes.length,
				voiceCuesLastMinute: this.voiceTimes.length,
				outboundUsed: this.outboundUsed,
				outboundLimit: this.limits.maxOutboundPerSession,
				maxReactionsPerMinute: this.limits.maxReactionsPerMinute,
				maxVoiceCuesPerMinute: this.limits.maxVoiceCuesPerMinute,
			},
			counters: { ...this.counters },
			lastRecall: this.lastRecall
				? { ...this.lastRecall, items: [...this.lastRecall.items] }
				: null,
		};
	}
}
