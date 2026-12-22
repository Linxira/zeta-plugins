/** Shared stream-persona constants and types. Pure data; no I/O. */
import type { RecallSummary } from "./recall.ts";

export const PLUGIN_ID = "stream-persona";

// ============================================================================
// Stream lifecycle
// ============================================================================

export const STREAM_STATUSES = ["idle", "live", "paused", "stopped", "safe_mode"] as const;
export type StreamStatus = (typeof STREAM_STATUSES)[number];

export const SEGMENT_STATUSES = ["pending", "active", "done", "skipped"] as const;
export type SegmentStatus = (typeof SEGMENT_STATUSES)[number];

export interface StreamSegment {
	id: string;
	title: string;
	goal: string;
	durationMinutes: number;
	status: SegmentStatus;
}

export interface PersonaProfile {
	name: string;
	tone: string;
	boundaries: readonly string[];
}

// ============================================================================
// Explicit Host grants
// ============================================================================

export const STREAM_GRANTS = ["avatar-control", "voice-output", "external.send"] as const;
export type StreamGrant = (typeof STREAM_GRANTS)[number];
export type StreamGrantMap = Record<StreamGrant, boolean>;

/**
 * Host-config-only aliases. They are normalized exclusively when grants are
 * read from Host wiring; tool arguments, event content, and prompt text can
 * never grant a capability. Unknown aliases are ignored.
 */
export const GRANT_ALIASES = {
	"external-send": "external.send",
	"audio-device": "voice-output",
} as const satisfies Record<string, StreamGrant>;
export type StreamGrantAlias = keyof typeof GRANT_ALIASES;
export type StreamGrantName = StreamGrant | StreamGrantAlias;

export type StreamGrantSource =
	| readonly StreamGrantName[]
	| Partial<Record<StreamGrantName, boolean>>
	| (() => readonly StreamGrantName[] | Partial<Record<StreamGrantName, boolean>> | undefined);

// ============================================================================
// Action cue whitelist
// ============================================================================

export const CUE_KINDS = ["avatar", "voice"] as const;
export type CueKind = (typeof CUE_KINDS)[number];

export const AVATAR_EXPRESSIONS = [
	"neutral",
	"happy",
	"sad",
	"angry",
	"surprised",
	"thinking",
	"confused",
	"shy",
	"excited",
] as const;
export type AvatarExpression = (typeof AVATAR_EXPRESSIONS)[number];

export const AVATAR_MOTIONS = [
	"idle",
	"wave",
	"nod",
	"head_shake",
	"bounce",
	"look_left",
	"look_right",
	"look_at_user",
	"think",
] as const;
export type AvatarMotion = (typeof AVATAR_MOTIONS)[number];

export const MAX_VOICE_TEXT_LENGTH = 280;

export interface AvatarCue {
	kind: "avatar";
	expression?: AvatarExpression;
	motion?: AvatarMotion;
}

export interface VoiceCue {
	kind: "voice";
	text: string;
}

export type ActionCue = AvatarCue | VoiceCue;

export interface CueRejection {
	code: string;
	message: string;
	field?: string;
}

// ============================================================================
// Audience events
// ============================================================================

export const LIVE_EVENT_KINDS = ["danmaku", "super_chat", "gift", "member", "room_status"] as const;
export type LiveEventKind = (typeof LIVE_EVENT_KINDS)[number];

export interface AudienceEvent {
	id: string;
	kind: LiveEventKind;
	user: { id: string; name: string };
	content: string;
	timestamp: number;
	meta: Record<string, string | number | boolean>;
}

export interface AudienceEventSummary {
	id: string;
	kind: LiveEventKind;
	user: { id: string; name: string };
	content: string;
	contentLength: number;
}

export interface ModerationPolicy {
	blockedKeywords: readonly string[];
	allowLinks: boolean;
	maxContentLength: number;
	escalationThreshold: number;
	escalationWindowMs: number;
	autoSafeModeOnEscalation: boolean;
}

export const DEFAULT_MODERATION_POLICY: ModerationPolicy = {
	blockedKeywords: ["stream key", "streamkey", "sessdata", "bili_jct", "credit card", "dox", "swat"],
	allowLinks: false,
	maxContentLength: 500,
	escalationThreshold: 3,
	escalationWindowMs: 60_000,
	autoSafeModeOnEscalation: false,
};

export interface ModerationHookDecision {
	action: "allow" | "block";
	reason?: string;
}

export type ModerationHook = (event: AudienceEvent) => ModerationHookDecision | undefined;

export interface ModerationOutcome {
	blocked: boolean;
	reasons: string[];
}

export interface EscalationNotice {
	userKey: string;
	count: number;
	reasons: string[];
	requiresHostReview: true;
	autoSafeMode: boolean;
}

export interface OutboundIntent {
	text: string;
	eventId?: string;
	user?: string;
}

// ============================================================================
// Limits and results
// ============================================================================

export interface StreamLimits {
	maxReactionsPerMinute: number;
	maxVoiceCuesPerMinute: number;
	maxOutboundPerSession: number;
	maxSegments: number;
	userCooldownMs: number;
}

export const DEFAULT_LIMITS: StreamLimits = {
	maxReactionsPerMinute: 12,
	maxVoiceCuesPerMinute: 6,
	maxOutboundPerSession: 10,
	maxSegments: 12,
	userCooldownMs: 3000,
};

export type DecisionAction = "react" | "ignore" | "suppressed" | "duplicate" | "block" | "escalate" | "invalid";

export interface AudienceDecision {
	action: DecisionAction;
	reason: string;
	message: string;
	ruleId?: string;
	event?: AudienceEventSummary;
	moderation?: ModerationOutcome;
	escalation?: EscalationNotice;
	cues: ActionCue[];
	rejectedCues: CueRejection[];
	outbound?: OutboundIntent;
	recall?: RecallSummary;
	warnings: string[];
	timestamp: number;
}

export type DirectorErrorCode =
	| "invalid_state"
	| "invalid_goal"
	| "invalid_segments"
	| "invalid_persona"
	| "empty_plan"
	| "no_segments";

export interface DirectorFailure {
	ok: false;
	code: DirectorErrorCode;
	message: string;
	status: DirectorStatus;
}

export interface DirectorResult {
	ok: boolean;
	status: DirectorStatus;
	code?: DirectorErrorCode;
	message?: string;
	recall?: RecallSummary;
	warnings?: string[];
}

export interface DirectorStatus {
	status: StreamStatus;
	goal: string;
	persona: PersonaProfile;
	plan: {
		segments: StreamSegment[];
		currentSegmentId: string | null;
		currentSegment: StreamSegment | null;
	};
	safeMode: {
		active: boolean;
		reason: string | null;
		since: number | null;
	};
	limits: StreamLimits;
	moderation: {
		blockedKeywordCount: number;
		allowLinks: boolean;
		maxContentLength: number;
		escalationThreshold: number;
		escalationWindowMs: number;
		autoSafeModeOnEscalation: boolean;
	};
	budgets: {
		reactionsLastMinute: number;
		voiceCuesLastMinute: number;
		outboundUsed: number;
		outboundLimit: number;
		maxReactionsPerMinute: number;
		maxVoiceCuesPerMinute: number;
	};
	counters: {
		eventsSeen: number;
		eventsInvalid: number;
		eventsBlocked: number;
		eventsEscalated: number;
		eventsDuplicate: number;
		reactions: number;
		suppressed: number;
	};
	lastRecall: RecallSummary | null;
}
