/**
 * Pure, deterministic roleplay timing policy for group chat, private chat, and
 * autonomous livestreams. It answers one question only: should the persona
 * speak now, wait, or stay silent? It never generates text, calls a model, reads
 * files, or touches the network. Clock and RNG are injectable for tests.
 */

export const PLUGIN_ID = "persona-roleplay";

// ============================================================================
// Enumerations and configuration
// ============================================================================

export const ROLEPLAY_MODES = ["group", "private", "stream"] as const;
export type RoleplayMode = (typeof ROLEPLAY_MODES)[number];

export const CADENCES = ["fast", "natural", "steady"] as const;
export type Cadence = (typeof CADENCES)[number];

export const DRIFT_LEVELS = ["off", "subtle", "active", "scattered", "wild"] as const;
export type DriftLevel = (typeof DRIFT_LEVELS)[number];

export const ANCHOR_POLICIES = ["strict", "balanced", "loose"] as const;
export type AnchorPolicy = (typeof ANCHOR_POLICIES)[number];

export const REACTION_STYLES = ["reserved", "natural", "lively"] as const;
export type ReactionStyle = (typeof REACTION_STYLES)[number];

export const QUOTE_FREQUENCIES = ["never", "occasionally", "often"] as const;
export type QuoteFrequency = (typeof QUOTE_FREQUENCIES)[number];

export const ROLEPLAY_TRIGGERS = ["messages", "silent_check", "timed_wait", "mention"] as const;
export type RoleplayTrigger = (typeof ROLEPLAY_TRIGGERS)[number];

export type RoleplayAction = "speak" | "wait" | "silent";

export interface PersonaRoleplayConfig {
	mode: RoleplayMode;
	cadence: Cadence;
	driftLevel: DriftLevel;
	anchorPolicy: AnchorPolicy;
	reactionStyle: ReactionStyle;
	quoteFrequency: QuoteFrequency;
	/** Baseline desire to speak, clamped to 0..1. The gate uses its square. */
	frequency: number;
	/** Upper bound for multi-message replies (1..8). */
	maxSegments: number;
	/** Host-configured name used to recognise textual mentions such as `@zeta`. */
	botName: string;
	/** Sliding allowance window. Host-only, clamped to 1s..1h. */
	roundWindowMs: number;
}

export const DEFAULT_PERSONA_ROLEPLAY_CONFIG: PersonaRoleplayConfig = {
	mode: "group",
	cadence: "natural",
	driftLevel: "subtle",
	anchorPolicy: "balanced",
	reactionStyle: "natural",
	quoteFrequency: "occasionally",
	frequency: 0.5,
	maxSegments: 3,
	botName: "zeta",
	roundWindowMs: 10 * 60_000,
};

export const CADENCE_WINDOWS_MS: Record<Cadence, number> = {
	fast: 450,
	natural: 1200,
	steady: 2400,
};

// ============================================================================
// Bounds
// ============================================================================

export const MAX_BATCH_MESSAGES = 64;
export const MAX_MESSAGE_CHARS = 2000;
export const MAX_BATCH_CHARS = 20_000;
export const MAX_DEDUPE_ENTRIES = 256;
export const MAX_RECENT_INTERVALS = 16;
export const MAX_DEBT = 16;
export const MAX_SEGMENTS = 8;
export const MOOD_HALF_LIFE_MS = 30 * 60_000;

// ============================================================================
// Messages, state and decisions
// ============================================================================

export interface AudienceMessage {
	id: string;
	text: string;
	userId?: string;
	userName?: string;
	/** Epoch milliseconds. Defaults to the engine clock and is never future-dated. */
	at?: number;
	mentionsBot?: boolean;
	replyToBot?: boolean;
}

export interface BatchSummary {
	count: number;
	firstAt: number;
	lastAt: number;
	textPreview: string;
}

export interface RoleplayBatchState {
	count: number;
	chars: number;
	firstAt: number | null;
	lastAt: number | null;
	textPreview: string;
	mentioned: boolean;
	truncated: boolean;
}

export interface MoodState {
	valence: number;
	energy: number;
	affinity: number;
	updatedAt: number;
}

export interface QuoteDecision {
	quote: boolean;
	probability: number;
	targetMessageId?: string;
}

export interface RoleplayStyle {
	driftLevel: DriftLevel;
	anchorPolicy: AnchorPolicy;
	reactionStyle: ReactionStyle;
	segments: number;
	toneHints: string[];
}

export interface RoleplayDecision {
	/** False when the input was malformed. Invalid decisions never throw. */
	valid: boolean;
	action: RoleplayAction;
	reason: string;
	priority: number;
	delayMs: number;
	probability: number;
	debtBefore: number;
	debtAfter: number;
	roundsUsed: number;
	allowance: number;
	quote: QuoteDecision;
	style: RoleplayStyle;
	memoryQuery?: string;
	batch: BatchSummary;
	mood: MoodState;
	trigger: RoleplayTrigger;
	mode: RoleplayMode;
	at: number;
}

export interface RoleplayLastDecision {
	action: RoleplayAction;
	reason: string;
	trigger: RoleplayTrigger;
	at: number;
}

export interface RoleplayState {
	mode: RoleplayMode;
	config: PersonaRoleplayConfig;
	pending: RoleplayBatchState;
	lastIncomingAt: number | null;
	lastSpokenAt: number | null;
	lastDecisionAt: number | null;
	lastDecision: RoleplayLastDecision | null;
	recentIntervals: number[];
	predictedNextAt: number | null;
	silentCheck: { dueAt: number | null; sampledAt: number | null };
	debt: number;
	rounds: {
		used: number;
		allowance: number;
		windowStartedAt: number | null;
		resetsAt: number | null;
	};
	seenIds: number;
	messagesIngested: number;
	decisions: number;
	mood: MoodState;
}

export interface RoleplayEngineOptions {
	/** Host-only configuration patch. Tool arguments can never supply this. */
	config?: Partial<PersonaRoleplayConfig> | null;
	now?: () => number;
	rng?: () => number;
}

/** Accepts either `{ config, now, rng }` or a direct config patch plus clock/RNG. */
export type RoleplayEngineInit = RoleplayEngineOptions | Partial<PersonaRoleplayConfig>;

export interface RoleplayIngestResult {
	accepted: number;
	duplicates: number;
	invalid: number;
	dropped: number;
	batch: BatchSummary;
}

export interface RoleplayEngine {
	readonly config: PersonaRoleplayConfig;
	/** Add one message or a list of messages. Never throws. */
	ingest(input: unknown): RoleplayIngestResult;
	/** Decide speak/wait/silent. Never throws; malformed input is an invalid decision. */
	decide(input?: unknown): RoleplayDecision;
	/** Add deltas to a decaying mood (values clamped to -1..1). */
	updateMood(delta: unknown): MoodState;
	getState(): RoleplayState;
	reset(): void;
}

// ============================================================================
// Small pure helpers
// ============================================================================

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toFinite(value: unknown, fallback: number): number {
	try {
		const number = typeof value === "number" ? value : Number(value);
		return Number.isFinite(number) ? number : fallback;
	} catch {
		return fallback;
	}
}

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
	const number = toFinite(value, fallback);
	return Math.min(max, Math.max(min, Math.trunc(number)));
}

function round4(value: number): number {
	return Math.round(clamp(value, 0, 1) * 10_000) / 10_000;
}

function pickEnum<T extends string>(value: unknown, values: readonly T[], fallback: T): T {
	return typeof value === "string" && (values as readonly string[]).includes(value) ? (value as T) : fallback;
}

function cloneMood(mood: MoodState): MoodState {
	return { ...mood };
}

export function normalizeRoleplayTrigger(value: unknown): RoleplayTrigger | null {
	if (value === undefined || value === null || value === "") return "messages";
	if (typeof value !== "string") return null;
	const normalized = value.trim().toLowerCase().replace(/-/g, "_");
	return (ROLEPLAY_TRIGGERS as readonly string[]).includes(normalized) ? (normalized as RoleplayTrigger) : null;
}

/** p = clamp(frequency, 0, 1)^2. Mentions bypass this gate entirely. */
export function speakProbability(frequency: unknown): number {
	const normalized = clamp(toFinite(frequency, 0), 0, 1);
	return normalized * normalized;
}

/** ceil(16 * frequency), capped at 8 below 0.5 and 16 at or above it. */
export function plannerAllowance(frequency: unknown): number {
	const normalized = clamp(toFinite(frequency, 0), 0, 1);
	const raw = Math.ceil(16 * normalized);
	return Math.min(raw, normalized < 0.5 ? 8 : 16);
}

const DRIFT_TONE_HINTS: Record<DriftLevel, readonly string[]> = {
	off: [],
	subtle: ["grounded", "warm"],
	active: ["curious", "playful"],
	scattered: ["tangential", "restless", "impulsive"],
	wild: ["theatrical", "unpredictable", "chaotic"],
};

/** Tone tags only. Deliberately contains no prompt or instruction text. */
export function toneHintsForDrift(level: DriftLevel): string[] {
	return [...(DRIFT_TONE_HINTS[level] ?? DRIFT_TONE_HINTS.subtle)];
}

// ============================================================================
// Quote probability
// ============================================================================

export interface QuoteFactors {
	/** Message gap between the candidate quote and the latest message. */
	distance?: number;
	/** Number of messages in the current batch. */
	burst?: number;
	/** Character length of the candidate quote target. */
	length?: number;
}

export type QuoteProbabilityInput =
	| QuoteFrequency
	| (QuoteFactors & { frequency?: QuoteFrequency; quoteFrequency?: QuoteFrequency });

/**
 * Original quote-likelihood heuristic:
 * - never -> 0; occasionally -> 0.15; often -> 0.35;
 * - distance decays the base (1 / (1 + 0.15 * distance));
 * - burst adds up to +30%; length adds up to +30%;
 * - result clamped to 0..1 and rounded to four decimals.
 */
export function quoteProbability(input: QuoteProbabilityInput, factors: QuoteFactors = {}): number {
	let frequency: unknown = input;
	let merged: QuoteFactors = factors;
	if (isPlainObject(input)) {
		frequency = input.frequency ?? input.quoteFrequency;
		merged = { ...input, ...factors };
	} else if (typeof input !== "string") {
		return 0;
	}
	if (frequency === "never") return 0;
	const base = frequency === "often" ? 0.35 : frequency === "occasionally" ? 0.15 : 0;
	if (base === 0) return 0;
	const distance = clamp(toFinite(merged.distance, 0), 0, 100);
	const burst = clampInt(merged.burst, 1, 1, MAX_BATCH_MESSAGES);
	const length = clamp(toFinite(merged.length, 0), 0, MAX_BATCH_CHARS);
	const distanceFactor = 1 / (1 + 0.15 * distance);
	const burstFactor = 1 + Math.min(0.3, 0.05 * (burst - 1));
	const lengthFactor = 1 + Math.min(0.3, length / 10_000);
	return round4(base * distanceFactor * burstFactor * lengthFactor);
}

// ============================================================================
// Config resolution
// ============================================================================

function resolveConfig(partial: Partial<PersonaRoleplayConfig> | null | undefined): PersonaRoleplayConfig {
	const source = isPlainObject(partial) ? partial : {};
	return {
		mode: pickEnum(source.mode, ROLEPLAY_MODES, DEFAULT_PERSONA_ROLEPLAY_CONFIG.mode),
		cadence: pickEnum(source.cadence, CADENCES, DEFAULT_PERSONA_ROLEPLAY_CONFIG.cadence),
		driftLevel: pickEnum(source.driftLevel, DRIFT_LEVELS, DEFAULT_PERSONA_ROLEPLAY_CONFIG.driftLevel),
		anchorPolicy: pickEnum(source.anchorPolicy, ANCHOR_POLICIES, DEFAULT_PERSONA_ROLEPLAY_CONFIG.anchorPolicy),
		reactionStyle: pickEnum(source.reactionStyle, REACTION_STYLES, DEFAULT_PERSONA_ROLEPLAY_CONFIG.reactionStyle),
		quoteFrequency: pickEnum(
			source.quoteFrequency,
			QUOTE_FREQUENCIES,
			DEFAULT_PERSONA_ROLEPLAY_CONFIG.quoteFrequency,
		),
		frequency: clamp(
			toFinite(source.frequency, DEFAULT_PERSONA_ROLEPLAY_CONFIG.frequency),
			0,
			1,
		),
		maxSegments: clampInt(source.maxSegments, DEFAULT_PERSONA_ROLEPLAY_CONFIG.maxSegments, 1, MAX_SEGMENTS),
		botName:
			typeof source.botName === "string" && source.botName.trim().length > 0
				? source.botName.trim().slice(0, 32)
				: DEFAULT_PERSONA_ROLEPLAY_CONFIG.botName,
		roundWindowMs: clampInt(
			source.roundWindowMs,
			DEFAULT_PERSONA_ROLEPLAY_CONFIG.roundWindowMs,
			1_000,
			3_600_000,
		),
	};
}

// ============================================================================
// Engine internals
// ============================================================================

interface InternalMessage {
	id: string;
	text: string;
	at: number;
	userName?: string;
	mentioned: boolean;
}

interface NormalizedMessage {
	id: string;
	text: string;
	at: number;
	userName?: string;
	mentioned: boolean;
}

interface DecisionDraft {
	valid: boolean;
	action: RoleplayAction;
	reason: string;
	priority: number;
	delayMs: number;
	probability: number;
	debtBefore: number;
	roundsUsed: number;
	quote: QuoteDecision;
	segments: number;
	memoryQuery?: string;
	batch: BatchSummary;
	trigger: RoleplayTrigger;
	at: number;
}

function readUserName(raw: Record<string, unknown>): string | undefined {
	if (typeof raw.userName === "string" && raw.userName.trim().length > 0) {
		return raw.userName.trim().slice(0, 80);
	}
	if (typeof raw.user === "string" && raw.user.trim().length > 0) {
		return raw.user.trim().slice(0, 80);
	}
	if (isPlainObject(raw.user) && typeof raw.user.name === "string" && raw.user.name.trim().length > 0) {
		return raw.user.name.trim().slice(0, 80);
	}
	return undefined;
}

function textualMention(raw: Record<string, unknown>, text: string, botName: string): boolean {
	if (raw.mentionsBot === true || raw.replyToBot === true || raw.mention === true) return true;
	if (typeof raw.replyTo === "string" && raw.replyTo.trim().toLowerCase() === botName.toLowerCase()) return true;
	return botName.length > 0 && text.toLowerCase().includes(`@${botName.toLowerCase()}`);
}

const CONFIG_KEYS = [
	"mode",
	"cadence",
	"driftLevel",
	"anchorPolicy",
	"reactionStyle",
	"quoteFrequency",
	"frequency",
	"maxSegments",
	"botName",
	"roundWindowMs",
] as const;

function normalizeEngineOptions(input: RoleplayEngineInit): RoleplayEngineOptions {
	if (!isPlainObject(input)) return {};
	const source = input as Record<string, unknown>;
	if ("config" in source) {
		return {
			config: source.config as Partial<PersonaRoleplayConfig> | null | undefined,
			...(typeof source.now === "function" ? { now: source.now as () => number } : {}),
			...(typeof source.rng === "function" ? { rng: source.rng as () => number } : {}),
		};
	}
	const patch: Record<string, unknown> = {};
	for (const key of CONFIG_KEYS) {
		if (key in source) patch[key] = source[key];
	}
	return {
		...(Object.keys(patch).length > 0 ? { config: patch as Partial<PersonaRoleplayConfig> } : {}),
		...(typeof source.now === "function" ? { now: source.now as () => number } : {}),
		...(typeof source.rng === "function" ? { rng: source.rng as () => number } : {}),
	};
}

export function createRoleplayEngine(options: RoleplayEngineInit = {}): RoleplayEngine {
	const safeOptions = normalizeEngineOptions(options);
	let config: PersonaRoleplayConfig;
	try {
		config = resolveConfig(safeOptions.config);
	} catch {
		config = resolveConfig({});
	}

	const nowSource = typeof safeOptions.now === "function" ? safeOptions.now : () => Date.now();
	const rngSource = typeof safeOptions.rng === "function" ? safeOptions.rng : () => Math.random();

	function clock(): number {
		try {
			const value = toFinite(nowSource(), Date.now());
			return Math.max(0, value);
		} catch {
			return Date.now();
		}
	}

	function draw(): number {
		try {
			return clamp(toFinite(rngSource(), 0.5), 0, 1);
		} catch {
			return 0.5;
		}
	}

	let pendingMessages: InternalMessage[] = [];
	let pendingChars = 0;
	let pendingPreview = "";
	let pendingMentioned = false;
	let pendingTruncated = false;
	let syntheticSeq = 0;

	const seen = new Map<string, true>();
	const startedAt = clock();

	const state = {
		lastIncomingAt: null as number | null,
		lastSpokenAt: null as number | null,
		lastDecisionAt: null as number | null,
		lastDecision: null as RoleplayLastDecision | null,
		recentIntervals: [] as number[],
		silentCheck: { dueAt: null as number | null, sampledAt: null as number | null },
		debt: 0,
		rounds: {
			used: 0,
			windowStartedAt: null as number | null,
			resetsAt: null as number | null,
		},
		messagesIngested: 0,
		decisions: 0,
		mood: { valence: 0, energy: 0, affinity: 0, updatedAt: startedAt },
	};

	function resetPending(): void {
		pendingMessages = [];
		pendingChars = 0;
		pendingPreview = "";
		pendingMentioned = false;
		pendingTruncated = false;
	}

	function rememberSeen(id: string): void {
		seen.set(id, true);
		if (seen.size > MAX_DEDUPE_ENTRIES) {
			const oldest = seen.keys().next().value;
			if (oldest !== undefined) seen.delete(oldest);
		}
	}

	function snapshotBatch(): BatchSummary {
		return {
			count: pendingMessages.length,
			firstAt: pendingMessages[0]?.at ?? 0,
			lastAt: pendingMessages[pendingMessages.length - 1]?.at ?? 0,
			textPreview: pendingPreview,
		};
	}

	function styleFor(segments: number): RoleplayStyle {
		return {
			driftLevel: config.driftLevel,
			anchorPolicy: config.anchorPolicy,
			reactionStyle: config.reactionStyle,
			segments,
			toneHints: toneHintsForDrift(config.driftLevel),
		};
	}

	function prettyText(text: string): string {
		return text.replace(/\s+/g, " ").trim();
	}

	function latestTextMessage(): InternalMessage | undefined {
		for (let index = pendingMessages.length - 1; index >= 0; index -= 1) {
			const message = pendingMessages[index];
			if (message && prettyText(message.text).length > 0) return message;
		}
		return undefined;
	}

	function buildMemoryQuery(): string | undefined {
		const latest = latestTextMessage();
		if (!latest) return undefined;
		const text = prettyText(latest.text).slice(0, 180);
		if (!text) return undefined;
		const user = latest.userName?.trim().slice(0, 40);
		const query = user ? `${user}: ${text}` : text;
		return query.slice(0, 200);
	}

	function previewQuote(): QuoteDecision {
		const target = latestTextMessage();
		if (!target) return { quote: false, probability: 0 };
		const probability = quoteProbability({
			frequency: config.quoteFrequency,
			distance: 0,
			burst: pendingMessages.length,
			length: target.text.length,
		});
		return { quote: false, probability };
	}

	function chooseQuote(): QuoteDecision {
		const target = latestTextMessage();
		if (!target) return { quote: false, probability: 0 };
		const probability = quoteProbability({
			frequency: config.quoteFrequency,
			distance: 0,
			burst: pendingMessages.length,
			length: target.text.length,
		});
		if (probability <= 0) return { quote: false, probability };
		const quote = draw() < probability;
		return {
			quote,
			probability,
			...(quote ? { targetMessageId: target.id } : {}),
		};
	}

	function chooseSegments(): number {
		const maximum = config.maxSegments;
		if (maximum <= 1) return 1;
		const multiProbability = clamp(0.2 + 0.55 * config.frequency, 0, 0.85);
		if (draw() >= multiProbability) return 1;
		const span = maximum - 1;
		const extra = Math.min(span, 1 + Math.floor(draw() * span));
		return 1 + extra;
	}

	function decayMood(at: number): void {
		const elapsed = at - state.mood.updatedAt;
		if (elapsed <= 0) return;
		const factor = Math.pow(0.5, elapsed / MOOD_HALF_LIFE_MS);
		state.mood.valence = clamp(state.mood.valence * factor, -1, 1);
		state.mood.energy = clamp(state.mood.energy * factor, -1, 1);
		state.mood.affinity = clamp(state.mood.affinity * factor, -1, 1);
		state.mood.updatedAt = at;
	}

	function rollRounds(at: number): void {
		if (state.rounds.windowStartedAt === null) return;
		if (at - state.rounds.windowStartedAt >= config.roundWindowMs) {
			state.rounds.used = 0;
			state.rounds.windowStartedAt = null;
			state.rounds.resetsAt = null;
		}
	}

	function meanInterval(fallback: number): number {
		const intervals = state.recentIntervals;
		if (intervals.length === 0) {
			return clamp(fallback * 2, 250, 120_000);
		}
		let total = 0;
		let counted = 0;
		for (const interval of intervals) {
			if (Number.isFinite(interval) && interval > 0) {
				total += interval;
				counted += 1;
			}
		}
		if (counted === 0) return clamp(fallback * 2, 250, 120_000);
		return clamp(total / counted, 250, 120_000);
	}

	function predictNextArrival(at: number): number {
		const fallback = CADENCE_WINDOWS_MS[config.cadence];
		const latest = Math.max(state.lastIncomingAt ?? Number.NEGATIVE_INFINITY, state.lastSpokenAt ?? Number.NEGATIVE_INFINITY);
		const anchor = Number.isFinite(latest) ? latest : at;
		return anchor + meanInterval(fallback);
	}

	function finalize(draft: DecisionDraft): RoleplayDecision {
		const decision: RoleplayDecision = {
			valid: draft.valid,
			action: draft.action,
			reason: draft.reason,
			priority: draft.priority,
			delayMs: draft.delayMs,
			probability: draft.probability,
			debtBefore: draft.debtBefore,
			debtAfter: state.debt,
			roundsUsed: state.rounds.used,
			allowance: plannerAllowance(config.frequency),
			quote: draft.quote,
			style: styleFor(draft.segments),
			...(draft.memoryQuery !== undefined ? { memoryQuery: draft.memoryQuery } : {}),
			batch: draft.batch,
			mood: cloneMood(state.mood),
			trigger: draft.trigger,
			mode: config.mode,
			at: draft.at,
		};
		state.decisions += 1;
		state.lastDecisionAt = draft.at;
		state.lastDecision = {
			action: decision.action,
			reason: decision.reason,
			trigger: decision.trigger,
			at: decision.at,
		};
		return decision;
	}

	function invalidDecision(reason: string, at: number): RoleplayDecision {
		return {
			valid: false,
			action: "silent",
			reason,
			priority: 0,
			delayMs: 0,
			probability: speakProbability(config.frequency),
			debtBefore: state.debt,
			debtAfter: state.debt,
			roundsUsed: state.rounds.used,
			allowance: plannerAllowance(config.frequency),
			quote: { quote: false, probability: 0 },
			style: styleFor(1),
			batch: { count: 0, firstAt: 0, lastAt: 0, textPreview: "" },
			mood: cloneMood(state.mood),
			trigger: "messages",
			mode: config.mode,
			at,
		};
	}

	function finishSpeak(
		reason: string,
		trigger: RoleplayTrigger,
		at: number,
		probability: number,
		debtBefore: number,
		batch: BatchSummary,
		priority: number,
		countRound: boolean,
	): RoleplayDecision {
		const quote = chooseQuote();
		const segments = chooseSegments();
		const memoryQuery = buildMemoryQuery();
		if (countRound) {
			state.rounds.used += 1;
			if (state.rounds.windowStartedAt === null) {
				state.rounds.windowStartedAt = at;
				state.rounds.resetsAt = at + config.roundWindowMs;
			}
		}
		state.lastSpokenAt = at;
		state.silentCheck.dueAt = null;
		state.silentCheck.sampledAt = null;
		resetPending();
		return finalize({
			valid: true,
			action: "speak",
			reason,
			priority,
			delayMs: 0,
			probability,
			debtBefore,
			roundsUsed: state.rounds.used,
			quote,
			segments,
			...(memoryQuery !== undefined ? { memoryQuery } : {}),
			batch,
			trigger,
			at,
		});
	}

	function finishNonSpeak(
		action: "wait" | "silent",
		reason: string,
		trigger: RoleplayTrigger,
		at: number,
		probability: number,
		debtBefore: number,
		batch: BatchSummary,
		options: { priority: number; delayMs?: number; consume: boolean },
	): RoleplayDecision {
		const quote = previewQuote();
		if (options.consume) resetPending();
		return finalize({
			valid: true,
			action,
			reason,
			priority: options.priority,
			delayMs: Math.max(0, Math.ceil(options.delayMs ?? 0)),
			probability,
			debtBefore,
			roundsUsed: state.rounds.used,
			quote,
			segments: 1,
			batch,
			trigger,
			at,
		});
	}

	function evaluateSilentCheck(at: number, probability: number, debtBefore: number, batch: BatchSummary): RoleplayDecision {
		const fallback = CADENCE_WINDOWS_MS[config.cadence];
		const mean = meanInterval(fallback);
		const hasBatch = pendingMessages.length > 0;

		if (state.silentCheck.dueAt === null) {
			const latest = Math.max(
				state.lastIncomingAt ?? Number.NEGATIVE_INFINITY,
				state.lastSpokenAt ?? Number.NEGATIVE_INFINITY,
			);
			const anchor = Number.isFinite(latest) ? latest : at;
			state.silentCheck.dueAt = anchor + mean;
			state.silentCheck.sampledAt = null;
		}
		let dueAt = state.silentCheck.dueAt ?? at;
		if (hasBatch) {
			dueAt = Math.max(dueAt, (state.lastIncomingAt ?? at) + CADENCE_WINDOWS_MS[config.cadence]);
			state.silentCheck.dueAt = dueAt;
		}

		if (at < dueAt) {
			return finishNonSpeak("wait", "silent_check_wait", "silent_check", at, probability, debtBefore, batch, {
				priority: 22,
				delayMs: dueAt - at,
				consume: false,
			});
		}

		state.silentCheck.sampledAt = at;
		const roll = draw();
		const passed = probability > 0 && roll < probability;
		if (!passed) {
			state.silentCheck.dueAt = at + mean;
			return finishNonSpeak(
				"silent",
				"silent_check_no_speech",
				"silent_check",
				at,
				probability,
				debtBefore,
				batch,
				{ priority: 8, delayMs: mean, consume: true },
			);
		}
		if (state.debt > 0) {
			state.debt = Math.max(0, state.debt - 1);
			state.silentCheck.dueAt = at + mean;
			return finishNonSpeak("silent", "debt_repayment", "silent_check", at, probability, debtBefore, batch, {
				priority: 8,
				delayMs: mean,
				consume: true,
			});
		}
		if (state.rounds.used >= plannerAllowance(config.frequency)) {
			state.debt = Math.min(MAX_DEBT, state.debt + 1);
			state.silentCheck.dueAt = at + mean;
			return finishNonSpeak(
				"silent",
				"allowance_exhausted",
				"silent_check",
				at,
				probability,
				debtBefore,
				batch,
				{ priority: 6, delayMs: mean, consume: true },
			);
		}
		const reason = hasBatch ? "silent_check" : "silent_check_initiative";
		return finishSpeak(reason, "silent_check", at, probability, debtBefore, batch, hasBatch ? 50 : 45, true);
	}

	function evaluate(trigger: RoleplayTrigger, at: number): RoleplayDecision {
		rollRounds(at);
		decayMood(at);
		const probability = speakProbability(config.frequency);
		const debtBefore = state.debt;
		const batch = snapshotBatch();
		const mentioned = trigger === "mention" || pendingMentioned;

		if (pendingMessages.length > 0 && mentioned) {
			// Mentions bypass debounce, the probability gate, debt, and the planner allowance.
			return finishSpeak("mention", trigger, at, 1, debtBefore, batch, 100, false);
		}

		if (trigger === "silent_check") {
			return evaluateSilentCheck(at, probability, debtBefore, batch);
		}

		if (pendingMessages.length === 0) {
			return finishNonSpeak("silent", "no_messages", trigger, at, probability, debtBefore, batch, {
				priority: 0,
				consume: false,
			});
		}

		const windowMs = CADENCE_WINDOWS_MS[config.cadence];
		const elapsed = Math.max(0, at - (state.lastIncomingAt ?? at));
		if (elapsed < windowMs) {
			return finishNonSpeak("wait", trigger === "timed_wait" ? "timed_wait" : "debounce", trigger, at, probability, debtBefore, batch, {
				priority: 20,
				delayMs: windowMs - elapsed,
				consume: false,
			});
		}

		if (config.mode === "private") {
			// Private chat is a direct conversation: keep debounce, but do not
			// apply the group/livestream frequency gate, debt, or round allowance.
			return finishSpeak("private", trigger, at, 1, debtBefore, batch, 55, false);
		}

		const roll = draw();
		if (!(probability > 0 && roll < probability)) {
			return finishNonSpeak("silent", "probability_gate", trigger, at, probability, debtBefore, batch, {
				priority: 10,
				consume: true,
			});
		}
		if (state.debt > 0) {
			state.debt = Math.max(0, state.debt - 1);
			return finishNonSpeak("silent", "debt_repayment", trigger, at, probability, debtBefore, batch, {
				priority: 8,
				consume: true,
			});
		}
		if (state.rounds.used >= plannerAllowance(config.frequency)) {
			state.debt = Math.min(MAX_DEBT, state.debt + 1);
			return finishNonSpeak("silent", "allowance_exhausted", trigger, at, probability, debtBefore, batch, {
				priority: 6,
				consume: true,
			});
		}
		return finishSpeak("speak", trigger, at, probability, debtBefore, batch, 60, true);
	}

	function normalizeMessage(raw: unknown, at: number): NormalizedMessage | null {
		if (!isPlainObject(raw)) return null;
		const idSource =
			typeof raw.id === "string" ? raw.id : typeof raw.messageId === "string" ? raw.messageId : null;
		if (idSource === null || idSource.trim().length === 0) return null;
		const textSource =
			typeof raw.text === "string" ? raw.text : typeof raw.content === "string" ? raw.content : null;
		if (textSource === null) return null;
		const atSource = toFinite(raw.at ?? raw.timestamp, at);
		return {
			id: idSource.trim().slice(0, 200),
			text: textSource,
			at: Math.max(0, Math.min(atSource, at)),
			userName: readUserName(raw),
			mentioned: textualMention(raw, textSource, config.botName),
		};
	}

	function appendMessage(message: NormalizedMessage): "accepted" | "dropped" {
		if (pendingMessages.length >= MAX_BATCH_MESSAGES || pendingChars >= MAX_BATCH_CHARS) {
			pendingTruncated = true;
			return "dropped";
		}
		const remaining = MAX_BATCH_CHARS - pendingChars;
		let text = message.text;
		if (text.length > MAX_MESSAGE_CHARS || text.length > remaining) {
			text = text.slice(0, Math.min(MAX_MESSAGE_CHARS, remaining));
			pendingTruncated = true;
		}
		pendingMessages.push({
			id: message.id,
			text,
			at: message.at,
			...(message.userName !== undefined ? { userName: message.userName } : {}),
			mentioned: message.mentioned,
		});
		pendingChars += text.length;
		pendingMentioned = pendingMentioned || message.mentioned;
		if (text.length > 0 && pendingPreview.length < 240) {
			const addition = `${pendingPreview.length > 0 ? " / " : ""}${text}`;
			pendingPreview = `${pendingPreview}${addition}`.slice(0, 240);
		}
		const previous = state.lastIncomingAt;
		if (previous !== null && message.at > previous) {
			state.recentIntervals.push(message.at - previous);
			if (state.recentIntervals.length > MAX_RECENT_INTERVALS) {
				state.recentIntervals.splice(0, state.recentIntervals.length - MAX_RECENT_INTERVALS);
			}
		}
		state.lastIncomingAt = previous === null ? message.at : Math.max(previous, message.at);
		state.messagesIngested += 1;
		state.silentCheck.dueAt = null;
		state.silentCheck.sampledAt = null;
		return "accepted";
	}

	function ingestList(list: unknown[], at: number): RoleplayIngestResult {
		let accepted = 0;
		let duplicates = 0;
		let invalid = 0;
		let dropped = 0;
		for (const raw of list) {
			const message = normalizeMessage(raw, at);
			if (!message) {
				invalid += 1;
				continue;
			}
			if (seen.has(message.id)) {
				duplicates += 1;
				continue;
			}
			rememberSeen(message.id);
			const outcome = appendMessage(message);
			if (outcome === "dropped") dropped += 1;
			else accepted += 1;
		}
		return { accepted, duplicates, invalid, dropped, batch: snapshotBatch() };
	}

	function ingest(input: unknown): RoleplayIngestResult {
		const at = clock();
		try {
			const list = Array.isArray(input) ? input : [input];
			return ingestList(list, at);
		} catch {
			return { accepted: 0, duplicates: 0, invalid: 1, dropped: 0, batch: snapshotBatch() };
		}
	}

	function decide(input?: unknown): RoleplayDecision {
		const at = clock();
		try {
			if (input !== undefined && !isPlainObject(input)) {
				return invalidDecision("invalid_input", at);
			}
			const source = (input ?? {}) as Record<string, unknown>;
			const trigger = normalizeRoleplayTrigger(source.trigger);
			if (trigger === null) return invalidDecision("invalid_input", at);

			if (source.text !== undefined && typeof source.text !== "string") {
				return invalidDecision("invalid_input", at);
			}
			if (source.messages !== undefined) {
				const list = Array.isArray(source.messages)
					? source.messages
					: isPlainObject(source.messages)
						? [source.messages]
						: null;
				if (list === null) return invalidDecision("invalid_input", at);
				const result = ingestList(list, at);
				if (list.length > 0 && result.accepted === 0 && result.invalid === list.length) {
					return invalidDecision("invalid_input", at);
				}
			}
			if (source.text !== undefined) {
				// A batch is ingested first; a trailing `text` is one more message.
				ingestList(
					[
						{
							id: `inline-${++syntheticSeq}`,
							text: source.text,
							at,
							mentionsBot: source.mention === true || source.mentionsBot === true,
							replyToBot: source.replyToBot === true,
						},
					],
					at,
				);
			}
			return evaluate(trigger, at);
		} catch {
			return invalidDecision("invalid_input", clock());
		}
	}

	function updateMood(delta: unknown): MoodState {
		const at = clock();
		decayMood(at);
		if (isPlainObject(delta)) {
			for (const key of ["valence", "energy", "affinity"] as const) {
				const value = toFinite(delta[key], Number.NaN);
				if (Number.isFinite(value)) {
					state.mood[key] = clamp(state.mood[key] + value, -1, 1);
				}
			}
			state.mood.updatedAt = at;
		}
		return cloneMood(state.mood);
	}

	function getState(): RoleplayState {
		const at = clock();
		decayMood(at);
		return {
			mode: config.mode,
			config: { ...config },
			pending: {
				count: pendingMessages.length,
				chars: pendingChars,
				firstAt: pendingMessages[0]?.at ?? null,
				lastAt: pendingMessages[pendingMessages.length - 1]?.at ?? null,
				textPreview: pendingPreview,
				mentioned: pendingMentioned,
				truncated: pendingTruncated,
			},
			lastIncomingAt: state.lastIncomingAt,
			lastSpokenAt: state.lastSpokenAt,
			lastDecisionAt: state.lastDecisionAt,
			lastDecision: state.lastDecision ? { ...state.lastDecision } : null,
			recentIntervals: [...state.recentIntervals],
			predictedNextAt: state.silentCheck.dueAt ?? predictNextArrival(at),
			silentCheck: { ...state.silentCheck },
			debt: state.debt,
			rounds: {
				used: state.rounds.used,
				allowance: plannerAllowance(config.frequency),
				windowStartedAt: state.rounds.windowStartedAt,
				resetsAt: state.rounds.resetsAt,
			},
			seenIds: seen.size,
			messagesIngested: state.messagesIngested,
			decisions: state.decisions,
			mood: cloneMood(state.mood),
		};
	}

	function reset(): void {
		resetPending();
		seen.clear();
		state.lastIncomingAt = null;
		state.lastSpokenAt = null;
		state.lastDecisionAt = null;
		state.lastDecision = null;
		state.recentIntervals = [];
		state.silentCheck = { dueAt: null, sampledAt: null };
		state.debt = 0;
		state.rounds = { used: 0, windowStartedAt: null, resetsAt: null };
		state.messagesIngested = 0;
		state.decisions = 0;
		state.mood = { valence: 0, energy: 0, affinity: 0, updatedAt: clock() };
		syntheticSeq = 0;
	}

	return {
		config: Object.freeze({ ...config }),
		ingest,
		decide,
		updateMood,
		getState,
		reset,
	};
}
