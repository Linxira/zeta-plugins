/**
 * Companion — unified 2D (Live2D-style), 3D (VRM-style), and desktop-pet state plugin.
 *
 * Layers:
 *   - behaviour: five tools (`companion_state`, `companion_mode`, `companion_action`,
 *     `companion_assets`, `companion_performance`) and the `/companion` command.
 *   - declarative panels (`plugin.json`): a list of status rows plus stage, control, and
 *     preview html pages.
 *   - web pages: `pages/stage.html` (transparent OBS-safe performance shell),
 *     `pages/control.html` (calibration controls), and `pages/companion.html`
 *     (2D/3D/pet preview). All are self-contained and render no external assets.
 *
 * Clean-room semantics only. The plugin never downloads, fetches, or reads model/animation
 * files: Live2D (2D), VRM (3D), and pet packs are user-provided through the asset-slot
 * contract returned by `companion_assets`. The desktop pet follows Zeta's pet interface
 * (`document/pet-interface.md`): state values are `idle | thinking | working | done | error |
 * dragging | clicked`, unknown values degrade to `idle`, and the serialized shape is
 * `{ "state": string, "text"?: string, "since": number }`.
 *
 * Security posture: model-issued actions are restricted to the declared whitelist. Fields or
 * action names that imply filesystem, screen, URL, input-device, shell, network, credential,
 * or host-grant capabilities are rejected with `permission_denied`. Prompt/argument text can
 * never grant a capability.
 *
 * Only the host-injected `ExtensionAPI` type is imported: the package needs no dependencies.
 */

import type { ExtensionAPI } from "@linxiraos/zeta";
import {
	VISEMES,
	createPerformanceDirector,
	estimateVisemes,
	isEmotionId,
	isGazeTarget,
	isGestureId,
	type EmotionState,
	type GazeTarget,
	type GestureRequest,
	type PerformanceDirector,
	type RendererProfile,
	type SpeechTimeline,
} from "./src/performance/index.ts";
import { mapFrameToLive2D } from "./src/adapters/live2d.ts";
import { mapFrameToVRM } from "./src/adapters/vrm.ts";

export * from "./src/performance/index.ts";
export * from "./src/adapters/live2d.ts";
export * from "./src/adapters/vrm.ts";

export const PLUGIN_ID = "companion";
export const PLUGIN_VERSION = "0.0.1";
export const COMPANION_PAGE = "pages/companion.html";
export const STAGE_PAGE = "pages/stage.html";
export const CONTROL_PAGE = "pages/control.html";

export const STATE_TOOL = "companion_state";
export const MODE_TOOL = "companion_mode";
export const ACTION_TOOL = "companion_action";
export const ASSETS_TOOL = "companion_assets";
export const PERFORMANCE_TOOL = "companion_performance";
export const COMMAND = "companion";

export const PERFORMANCE_ACTIONS = [
	"frame",
	"speak",
	"stop",
	"emotion",
	"gaze",
	"gesture",
	"reset",
] as const;
export type PerformanceAction = (typeof PERFORMANCE_ACTIONS)[number];

/** Default tick for `action: "frame"` when the caller does not supply `deltaMs`. */
export const PERFORMANCE_DEFAULT_DELTA_MS = 16.7;
/** Upper bound for one tool tick; the director substeps at 10 ms and caps at 100 ms. */
export const PERFORMANCE_MAX_DELTA_MS = 1000;
export const SPEECH_TEXT_MAX = 4000;
/** Fixed seed keeps the tool-driven director reproducible across sessions. */
export const PERFORMANCE_SEED = 0x5eedf00d;

// ---------------------------------------------------------------------------
// Whitelists and canonical identifiers
// ---------------------------------------------------------------------------

export const MODES = ["2d", "3d", "pet"] as const;
export type CompanionMode = (typeof MODES)[number];

export const PET_STATES = [
	"idle",
	"thinking",
	"working",
	"done",
	"error",
	"dragging",
	"clicked",
] as const;
export type PetState = (typeof PET_STATES)[number];

export const EXPRESSIONS = [
	"neutral",
	"happy",
	"sad",
	"angry",
	"surprised",
	"thinking",
	"confused",
	"shy",
	"excited",
	"sleepy",
	"curious",
] as const;
export type CompanionExpression = (typeof EXPRESSIONS)[number];

export const MOTIONS = [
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
export type CompanionMotion = (typeof MOTIONS)[number];

export const LOOK_TARGETS = ["none", "camera", "user", "left", "right"] as const;
export type LookTarget = (typeof LOOK_TARGETS)[number];

export const ACTIONS = [
	"greet",
	"agree",
	"disagree",
	"think",
	"cheer",
	"set_expression",
	"play_motion",
	"look_at",
	"set_pet_state",
	"reset",
] as const;
export type CompanionAction = (typeof ACTIONS)[number];

export const PET_TEXT_MAX = 120;
export const DURATION_MAX_MS = 30_000;
export const MAX_STRING_LENGTH = 80;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** Shape of `<pet dir>/state.json` from Zeta's pet interface (additive contract). */
export interface PetStateFile {
	state: PetState;
	text?: string;
	since: number;
}

export interface CompanionPose {
	/** Normalized look direction, -1 (left) .. 1 (right). */
	yaw: number;
	/** Normalized look direction, -1 (down) .. 1 (up). */
	pitch: number;
	/** Normalized head tilt, -1 .. 1. */
	roll: number;
	target: LookTarget;
}

export interface CompanionState {
	mode: CompanionMode;
	expression: CompanionExpression;
	motion: CompanionMotion;
	motionSeq: number;
	pose: CompanionPose;
	/** Expression / motion strength, 0..1. */
	intensity: number;
	durationMs: number;
	pet: PetStateFile;
	revision: number;
	lastAction: CompanionAction | null;
	updatedAt: number;
}

export interface View2DParameters {
	angleX: number;
	angleY: number;
	angleZ: number;
	bodyAngleX: number;
	eyeOpen: number;
	mouthOpen: number;
	mouthForm: number;
	browY: number;
}

export interface View2D {
	level: "2d";
	expression: CompanionExpression;
	expressionSlot: string;
	motion: CompanionMotion;
	motionSeq: number;
	motionSlot: {
		name: string;
		group: string;
		index: number;
		loop: boolean;
	};
	intensity: number;
	parameters: View2DParameters;
	pet: PetStateFile;
}

export type VrmExpressionPreset = "neutral" | "happy" | "angry" | "sad" | "relaxed" | "surprised";

export interface View3D {
	level: "3d";
	expression: CompanionExpression;
	preset: VrmExpressionPreset;
	expressionClip: string;
	expressionWeight: number;
	visemes: { aa: number; ih: number; ou: number; ee: number; oh: number };
	motion: CompanionMotion;
	motionSeq: number;
	motionClip: string;
	motionLoop: boolean;
	pose: {
		yaw: number;
		pitch: number;
		roll: number;
		target: LookTarget;
		headRotation: { x: number; y: number; z: number };
	};
	pet: PetStateFile;
}

export interface ViewPet {
	level: "pet";
	pet: PetStateFile;
	stateFile: PetStateFile;
	expression: CompanionExpression;
	motion: CompanionMotion;
	presentation: { expression: CompanionExpression; motion: CompanionMotion };
	bubble: string | null;
}

export type CompanionProjection = View2D | View3D | ViewPet;

export interface ActionDefinition {
	id: CompanionAction;
	summary: string;
	accepts: readonly string[];
	requires: "expression" | "motion" | "target" | "petState" | null;
	effect: {
		expression?: CompanionExpression;
		motion?: CompanionMotion;
		petState?: PetState;
		reset?: boolean;
	};
	defaultDurationMs: number;
}

export interface ActionSummary {
	id: CompanionAction;
	summary: string;
	accepts: string[];
	requires: string | null;
	effect: ActionDefinition["effect"];
	defaultDurationMs: number;
}

export type ActionRejectionCode =
	| "invalid_input"
	| "permission_denied"
	| "unknown_action"
	| "unknown_expression"
	| "unknown_motion"
	| "unknown_target"
	| "unknown_pet_state"
	| "missing_parameter"
	| "invalid_mode";

export interface ActionRejection {
	ok: false;
	code: ActionRejectionCode;
	message: string;
	field?: string;
}

export interface NormalizedActionRequest {
	action: CompanionAction;
	expression?: CompanionExpression;
	motion?: CompanionMotion;
	petState?: PetState;
	target?: LookTarget;
	text?: string;
	intensity?: number;
	durationMs?: number;
}

export type ActionValidation = { ok: true; request: NormalizedActionRequest } | ActionRejection;

export type ModeValidation = { ok: true; mode: CompanionMode } | ActionRejection;

export type ModeOutcome =
	| { ok: true; mode: CompanionMode; snapshot: CompanionSnapshot }
	| ActionRejection;

export type ActionOutcome =
	| { ok: true; applied: NormalizedActionRequest; snapshot: CompanionSnapshot }
	| ActionRejection;

export interface CompanionSnapshot {
	plugin: typeof PLUGIN_ID;
	version: string;
	mode: CompanionMode;
	level: CompanionMode;
	modes: CompanionMode[];
	state: CompanionState;
	view: CompanionProjection;
	projections: Record<CompanionMode, CompanionProjection>;
	petStateFile: PetStateFile;
	whitelists: {
		modes: CompanionMode[];
		expressions: CompanionExpression[];
		motions: CompanionMotion[];
		lookTargets: LookTarget[];
		actions: CompanionAction[];
		petStates: PetState[];
	};
	actions: ActionSummary[];
	assetSlots: typeof ASSET_SLOTS;
}

// ---------------------------------------------------------------------------
// Mapping tables (clean-room, config-driven slot names)
// ---------------------------------------------------------------------------

/**
 * Mapping from pet-interface state to the default companion presentation.
 * Actions such as `think` and `cheer` may override expression/motion explicitly,
 * while `set_pet_state` and external pet state files use this table.
 */
export const PET_PRESENTATION: Record<
	PetState,
	{ expression: CompanionExpression; motion: CompanionMotion }
> = {
	idle: { expression: "neutral", motion: "idle" },
	thinking: { expression: "thinking", motion: "think" },
	working: { expression: "neutral", motion: "idle" },
	done: { expression: "happy", motion: "nod" },
	error: { expression: "sad", motion: "head_shake" },
	dragging: { expression: "surprised", motion: "idle" },
	clicked: { expression: "happy", motion: "bounce" },
};

const NEUTRAL_2D_FACE = { eyeOpen: 1, mouthOpen: 0, mouthForm: 0, browY: 0 } as const;

const EXPRESSION_2D_FACE: Record<
	CompanionExpression,
	{ eyeOpen: number; mouthOpen: number; mouthForm: number; browY: number }
> = {
	neutral: { eyeOpen: 1, mouthOpen: 0, mouthForm: 0, browY: 0 },
	happy: { eyeOpen: 0.85, mouthOpen: 0.35, mouthForm: 0.9, browY: 0.3 },
	sad: { eyeOpen: 0.7, mouthOpen: 0, mouthForm: -0.7, browY: -0.4 },
	angry: { eyeOpen: 0.9, mouthOpen: 0.05, mouthForm: -0.8, browY: -0.7 },
	surprised: { eyeOpen: 1, mouthOpen: 0.7, mouthForm: 0.2, browY: 0.8 },
	thinking: { eyeOpen: 0.75, mouthOpen: 0, mouthForm: -0.1, browY: 0.1 },
	confused: { eyeOpen: 0.9, mouthOpen: 0.1, mouthForm: -0.2, browY: 0.4 },
	shy: { eyeOpen: 0.6, mouthOpen: 0.1, mouthForm: 0.5, browY: -0.2 },
	excited: { eyeOpen: 1, mouthOpen: 0.5, mouthForm: 1, browY: 0.6 },
	sleepy: { eyeOpen: 0.25, mouthOpen: 0.2, mouthForm: 0.05, browY: -0.2 },
	curious: { eyeOpen: 1, mouthOpen: 0.15, mouthForm: 0.2, browY: 0.5 },
};

const MOTION_2D: Record<CompanionMotion, { group: string; index: number; loop: boolean }> = {
	idle: { group: "Idle", index: 0, loop: true },
	wave: { group: "Greeting", index: 0, loop: false },
	nod: { group: "Agree", index: 0, loop: false },
	head_shake: { group: "Disagree", index: 0, loop: false },
	bounce: { group: "Cheer", index: 0, loop: false },
	look_left: { group: "Look", index: 0, loop: false },
	look_right: { group: "Look", index: 1, loop: false },
	look_at_user: { group: "Look", index: 2, loop: false },
	think: { group: "Think", index: 0, loop: false },
};

const EXPRESSION_3D_PRESET: Record<CompanionExpression, VrmExpressionPreset> = {
	neutral: "neutral",
	happy: "happy",
	sad: "sad",
	angry: "angry",
	surprised: "surprised",
	thinking: "relaxed",
	confused: "relaxed",
	shy: "relaxed",
	excited: "happy",
	sleepy: "relaxed",
	curious: "relaxed",
};

const MOTION_3D: Record<CompanionMotion, { clip: string; loop: boolean }> = {
	idle: { clip: "clip.idle", loop: true },
	wave: { clip: "clip.wave", loop: false },
	nod: { clip: "clip.nod", loop: false },
	head_shake: { clip: "clip.head_shake", loop: false },
	bounce: { clip: "clip.bounce", loop: false },
	look_left: { clip: "clip.look_left", loop: false },
	look_right: { clip: "clip.look_right", loop: false },
	look_at_user: { clip: "clip.look_at_user", loop: false },
	think: { clip: "clip.think", loop: false },
};

export const ACTION_DEFINITIONS: Record<CompanionAction, ActionDefinition> = {
	greet: {
		id: "greet",
		summary: "Wave and smile a greeting.",
		accepts: [],
		requires: null,
		effect: { expression: "happy", motion: "wave" },
		defaultDurationMs: 1400,
	},
	agree: {
		id: "agree",
		summary: "Nod in agreement.",
		accepts: [],
		requires: null,
		effect: { expression: "happy", motion: "nod" },
		defaultDurationMs: 900,
	},
	disagree: {
		id: "disagree",
		summary: "Shake head in disagreement.",
		accepts: [],
		requires: null,
		effect: { expression: "neutral", motion: "head_shake" },
		defaultDurationMs: 900,
	},
	think: {
		id: "think",
		summary: "Take a thinking pose and mark the pet state as thinking.",
		accepts: [],
		requires: null,
		effect: { expression: "thinking", motion: "think", petState: "thinking" },
		defaultDurationMs: 1800,
	},
	cheer: {
		id: "cheer",
		summary: "Celebrate with a bounce and mark the pet state as done.",
		accepts: [],
		requires: null,
		effect: { expression: "excited", motion: "bounce", petState: "done" },
		defaultDurationMs: 1200,
	},
	set_expression: {
		id: "set_expression",
		summary: "Set a whitelisted facial expression.",
		accepts: ["expression"],
		requires: "expression",
		effect: {},
		defaultDurationMs: 0,
	},
	play_motion: {
		id: "play_motion",
		summary: "Play a whitelisted motion with an optional whitelisted expression.",
		accepts: ["motion", "expression"],
		requires: "motion",
		effect: {},
		defaultDurationMs: 1200,
	},
	look_at: {
		id: "look_at",
		summary: "Aim the companion's gaze at a whitelisted look target.",
		accepts: ["target"],
		requires: "target",
		effect: {},
		defaultDurationMs: 0,
	},
	set_pet_state: {
		id: "set_pet_state",
		summary: "Set the pet-interface state with optional single-line bubble text.",
		accepts: ["petState", "text"],
		requires: "petState",
		effect: {},
		defaultDurationMs: 0,
	},
	reset: {
		id: "reset",
		summary: "Reset the companion to neutral idle.",
		accepts: [],
		requires: null,
		effect: { reset: true },
		defaultDurationMs: 0,
	},
};

/**
 * User-provided asset-slot contract. No path here is read, resolved, or fetched by
 * the plugin; a renderer outside Zeta core consumes the slots after the user places
 * their own Live2D model, VRM model, or pet pack in their asset directory.
 */
export const ASSET_SLOTS = {
	version: 1,
	source: "user-provided",
	downloadedByPlugin: false,
	note: "Slot contract only. Place your own Live2D/VRM/pet assets outside the plugin; nothing is downloaded, read, or executed here.",
	live2d: {
		level: "2d",
		modelSlot: "<user-asset-dir>/live2d/<model>/<model>.model3.json",
		expressionSlots: Object.fromEntries(EXPRESSIONS.map(expression => [expression, `expression.${expression}`])),
		motionSlots: Object.fromEntries(
			MOTIONS.map(motion => [
				motion,
				{
					slot: `motion.${motion}`,
					group: MOTION_2D[motion].group,
					index: MOTION_2D[motion].index,
					loop: MOTION_2D[motion].loop,
				},
			]),
		),
		parameterSlots: {
			angleX: "ParamAngleX",
			angleY: "ParamAngleY",
			angleZ: "ParamAngleZ",
			bodyAngleX: "ParamBodyAngleX",
			eyeOpen: "ParamEyeLOpen / ParamEyeROpen",
			mouthOpen: "ParamMouthOpenY",
			mouthForm: "ParamMouthForm",
			browY: "ParamBrowLY / ParamBrowRY",
		},
		parameterHint: "Suggested standard Live2D parameter ids; override in your renderer mapping if your model uses different ids.",
	},
	vrm: {
		level: "3d",
		modelSlot: "<user-asset-dir>/vrm/<model>.vrm",
		expressionSlots: Object.fromEntries(EXPRESSIONS.map(expression => [expression, EXPRESSION_3D_PRESET[expression]])),
		presetExpressions: ["neutral", "happy", "angry", "sad", "relaxed", "surprised"],
		motionSlots: Object.fromEntries(
			MOTIONS.map(motion => [
				motion,
				{ clip: MOTION_3D[motion].clip, loop: MOTION_3D[motion].loop },
			]),
		),
		visemeSlots: { aa: "aa", ih: "ih", ou: "ou", ee: "ee", oh: "oh" },
		lookAtSlots: [...LOOK_TARGETS],
	},
	pet: {
		stateFile: "<pet-dir>/state.json",
		commandsDir: "<pet-dir>/commands/",
		packDir: "user-provided pet pack directory (see Zeta pet-interface.md)",
		stateShape: "{ state: string, text?: string, since: number }",
		states: [...PET_STATES],
	},
};

// ---------------------------------------------------------------------------
// Normalizers, parsers, and pet-interface helpers
// ---------------------------------------------------------------------------

const MODE_ALIASES: Record<string, CompanionMode> = {
	"2d": "2d",
	level2d: "2d",
	level_2d: "2d",
	live2d: "2d",
	live_2d: "2d",
	"2d_live2d": "2d",
	"3d": "3d",
	level3d: "3d",
	level_3d: "3d",
	vrm: "3d",
	three_vrm: "3d",
	threevrm: "3d",
	"3d_vrm": "3d",
	pet: "pet",
	petmode: "pet",
	pet_mode: "pet",
};

const EXPRESSION_ALIASES: Record<string, CompanionExpression> = {
	surprise: "surprised",
	joy: "happy",
	glad: "happy",
	sorrow: "sad",
	mad: "angry",
	thoughtful: "thinking",
	uncertain: "confused",
	embarrassed: "shy",
	tired: "sleepy",
	question: "curious",
	questioning: "curious",
	calm: "neutral",
	idle: "neutral",
};

const MOTION_ALIASES: Record<string, CompanionMotion> = {
	headshake: "head_shake",
	shake_head: "head_shake",
	lookleft: "look_left",
	lookright: "look_right",
	lookatuser: "look_at_user",
	look_user: "look_at_user",
	look_camera: "look_at_user",
	thinking: "think",
	rest: "idle",
};

const TARGET_ALIASES: Record<string, LookTarget> = {
	center: "camera",
	front: "camera",
	viewer: "user",
	player: "user",
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Trim, split camelCase, lowercase, and collapse spaces/hyphens to underscores. */
export function normalizeToken(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	if (trimmed.length === 0 || trimmed.length > 256) return null;
	const token = trimmed
		.replace(/([a-z])([A-Z])/g, "$1_$2")
		.toLowerCase()
		.replace(/[\s-]+/g, "_")
		.replace(/_+/g, "_")
		.replace(/^_+|_+$/g, "");
	return token.length === 0 ? null : token;
}

function looksLikePathOrUrl(value: string): boolean {
	const trimmed = value.trim();
	if (trimmed.length === 0) return false;
	if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("\0")) return true;
	if (/^[a-zA-Z]:/.test(trimmed)) return true;
	if (trimmed.includes("..")) return true;
	if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) return true;
	if (/[\u0000-\u001f\u007f]/.test(trimmed)) return true;
	return false;
}

export function normalizeMode(value: unknown): CompanionMode | null {
	const token = normalizeToken(value);
	if (!token) return null;
	return MODE_ALIASES[token] ?? null;
}

export function normalizeExpression(value: unknown): CompanionExpression | null {
	const token = normalizeToken(value);
	if (!token) return null;
	const alias = EXPRESSION_ALIASES[token] ?? token;
	return (EXPRESSIONS as readonly string[]).includes(alias) ? (alias as CompanionExpression) : null;
}

export function normalizeMotion(value: unknown): CompanionMotion | null {
	const token = normalizeToken(value);
	if (!token) return null;
	const alias = MOTION_ALIASES[token] ?? token;
	return (MOTIONS as readonly string[]).includes(alias) ? (alias as CompanionMotion) : null;
}

export function normalizeLookTarget(value: unknown): LookTarget | null {
	const token = normalizeToken(value);
	if (!token) return null;
	const alias = TARGET_ALIASES[token] ?? token;
	return (LOOK_TARGETS as readonly string[]).includes(alias) ? (alias as LookTarget) : null;
}

export function normalizeAction(value: unknown): CompanionAction | null {
	const token = normalizeToken(value);
	if (!token) return null;
	return (ACTIONS as readonly string[]).includes(token) ? (token as CompanionAction) : null;
}

/** Pet-interface rule: unknown or malformed values degrade to `idle` instead of failing. */
export function normalizePetState(value: unknown): PetState {
	const token = normalizeToken(value);
	if (!token) return "idle";
	return (PET_STATES as readonly string[]).includes(token) ? (token as PetState) : "idle";
}

/** Single-line, control-character-free bubble text truncated to `PET_TEXT_MAX`. */
export function sanitizePetText(input: unknown, max: number = PET_TEXT_MAX): string | undefined {
	if (typeof input !== "string") return undefined;
	const limit = Number.isFinite(max) && max >= 1 ? Math.floor(max) : PET_TEXT_MAX;
	const singleLine = input
		.replace(/[\r\n\t]+/g, " ")
		.replace(/[\u0000-\u001f\u007f]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (singleLine.length === 0) return undefined;
	return singleLine.slice(0, limit);
}

/**
 * Parse an unknown pet state payload into the safe `state.json` shape.
 * Malformed roots, unknown states, invalid `since`, and long/multiline text never throw:
 * unknown state degrades to `idle`, `since` falls back to 0, and text is truncated.
 */
export function parsePetStateFile(raw: unknown): PetStateFile {
	if (!isPlainRecord(raw)) return { state: "idle", since: 0 };
	const state = normalizePetState(raw.state);
	const since =
		typeof raw.since === "number" && Number.isFinite(raw.since) && raw.since >= 0
			? Math.floor(raw.since)
			: 0;
	const text = sanitizePetText(raw.text);
	return text === undefined ? { state, since } : { state, text, since };
}

/** Compare out-of-order writes: an older `since` is stale. */
export function isPetStateStale(current: PetStateFile, incoming: PetStateFile): boolean {
	return incoming.since < current.since;
}

/** Keep `current` when `incoming` is older (`since` lower); otherwise accept the normalized incoming file. */
export function mergePetStateFile(current: PetStateFile, incoming: unknown): PetStateFile {
	const parsed = parsePetStateFile(incoming);
	return isPetStateStale(current, parsed) ? current : parsed;
}

function round3(value: number): number {
	return Math.round(value * 1000) / 1000;
}

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

export function toPetStateFile(state: CompanionState): PetStateFile {
	return parsePetStateFile(state.pet);
}

// ---------------------------------------------------------------------------
// Permission and whitelist validation
// ---------------------------------------------------------------------------

const FORBIDDEN_CAPABILITY_TOKENS: Record<string, true> = {
	file: true,
	files: true,
	filesystem: true,
	fs: true,
	path: true,
	paths: true,
	dir: true,
	directory: true,
	folder: true,
	url: true,
	urls: true,
	uri: true,
	link: true,
	http: true,
	https: true,
	fetch: true,
	network: true,
	web: true,
	browser: true,
	browse: true,
	screen: true,
	screens: true,
	screenshot: true,
	capture: true,
	monitor: true,
	monitors: true,
	desktop: true,
	window: true,
	windows: true,
	mouse: true,
	cursor: true,
	click: true,
	keyboard: true,
	key: true,
	keys: true,
	input: true,
	shell: true,
	exec: true,
	execute: true,
	command: true,
	commands: true,
	cmd: true,
	script: true,
	code: true,
	process: true,
	spawn: true,
	system: true,
	terminal: true,
	mic: true,
	microphone: true,
	camera: true,
	record: true,
	video: true,
	credential: true,
	credentials: true,
	secret: true,
	secrets: true,
	token: true,
	tokens: true,
	password: true,
	passwords: true,
	auth: true,
	authorization: true,
	grant: true,
	grants: true,
	permission: true,
	permissions: true,
	force: true,
	approve: true,
	approved: true,
	override: true,
	prompt: true,
	prompts: true,
	instruction: true,
	instructions: true,
	send: true,
	email: true,
	upload: true,
	download: true,
	move: true,
	drag: true,
	position: true,
	coordinate: true,
	coordinates: true,
	clipboard: true,
	hotkey: true,
	x: true,
	y: true,
};

const FORBIDDEN_ACTION_TOKENS: Record<string, true> = {
	...FORBIDDEN_CAPABILITY_TOKENS,
	open: true,
	type: true,
};

const ACTION_FIELD_ALIASES: Record<string, string> = {
	pet_state: "petState",
	duration_ms: "durationMs",
};

const COMMON_ACTION_FIELDS: Record<string, true> = {
	action: true,
	intensity: true,
	durationMs: true,
};

function hasForbiddenToken(value: string): boolean {
	const token = normalizeToken(value);
	if (!token) return false;
	return token.split("_").some(part => FORBIDDEN_CAPABILITY_TOKENS[part] === true);
}

function hasForbiddenActionToken(value: string): boolean {
	const token = normalizeToken(value);
	if (!token) return false;
	return token.split("_").some(part => FORBIDDEN_ACTION_TOKENS[part] === true);
}

function rejection(code: ActionRejectionCode, message: string, field?: string): ActionRejection {
	return field === undefined ? { ok: false, code, message } : { ok: false, code, message, field };
}

function canonicalFieldName(key: string): string {
	return ACTION_FIELD_ALIASES[key] ?? key;
}

function checkFieldName(key: string, allowed: ReadonlySet<string> | Record<string, true>): ActionRejection | null {
	const canonical = canonicalFieldName(key);
	const permitted = allowed instanceof Set ? allowed.has(canonical) : allowed[canonical] === true;
	if (permitted) return null;
	const tokens = normalizeToken(key)?.split("_") ?? [];
	if (tokens.some(token => FORBIDDEN_CAPABILITY_TOKENS[token] === true)) {
		return rejection(
			"permission_denied",
			`field "${key}" requests a forbidden capability; companion actions cannot access files, screens, URLs, input devices, or host grants`,
			key,
		);
	}
	return rejection("invalid_input", `unknown field "${key}"`, key);
}

/**
 * Validate a mode selection request. Accepts either a raw mode string or `{ mode }`.
 * Extra fields are rejected; forbidden capability fields are permission-denied.
 */
export function validateModeInput(input: unknown): ModeValidation {
	let raw: unknown = input;
	if (isPlainRecord(input)) {
		const allowed = new Set(["mode"]);
		for (const key of Object.keys(input)) {
			const problem = checkFieldName(key, allowed);
			if (problem) return problem;
		}
		raw = input.mode;
	} else if (typeof input !== "string") {
		return rejection("invalid_input", "mode must be a string (2d, 3d, or pet)");
	}
	if (typeof raw !== "string" || raw.trim().length === 0) {
		return rejection("invalid_mode", `mode must be one of: ${MODES.join(", ")}`, "mode");
	}
	if (looksLikePathOrUrl(raw)) {
		return rejection("permission_denied", "path-like or URL-like modes are not allowed", "mode");
	}
	const mode = normalizeMode(raw);
	if (!mode) {
		return rejection("invalid_mode", `unknown mode "${raw.trim().slice(0, 40)}"; expected one of: ${MODES.join(", ")}`, "mode");
	}
	return { ok: true, mode };
}

function parseWhitelistedExpression(value: unknown): { ok: true; value: CompanionExpression } | ActionRejection {
	if (typeof value !== "string" || value.trim().length === 0) {
		return rejection("invalid_input", "expression must be a non-empty string", "expression");
	}
	if (looksLikePathOrUrl(value) || hasForbiddenToken(value)) {
		return rejection("permission_denied", "path-like, URL-like, or capability expressions are not allowed", "expression");
	}
	const expression = normalizeExpression(value);
	if (!expression) {
		return rejection(
			"unknown_expression",
			`expression "${value.trim().slice(0, 40)}" is not whitelisted (${EXPRESSIONS.join(", ")})`,
			"expression",
		);
	}
	return { ok: true, value: expression };
}

function parseWhitelistedMotion(value: unknown): { ok: true; value: CompanionMotion } | ActionRejection {
	if (typeof value !== "string" || value.trim().length === 0) {
		return rejection("invalid_input", "motion must be a non-empty string", "motion");
	}
	if (looksLikePathOrUrl(value) || hasForbiddenToken(value)) {
		return rejection("permission_denied", "path-like, URL-like, or capability motions are not allowed", "motion");
	}
	const motion = normalizeMotion(value);
	if (!motion) {
		return rejection(
			"unknown_motion",
			`motion "${value.trim().slice(0, 40)}" is not whitelisted (${MOTIONS.join(", ")})`,
			"motion",
		);
	}
	return { ok: true, value: motion };
}

function parseWhitelistedTarget(value: unknown): { ok: true; value: LookTarget } | ActionRejection {
	if (typeof value !== "string" || value.trim().length === 0) {
		return rejection("invalid_input", "target must be a non-empty string", "target");
	}
	if (looksLikePathOrUrl(value)) {
		return rejection("permission_denied", "path-like or URL-like targets are not allowed", "target");
	}
	const target = normalizeLookTarget(value);
	if (!target) {
		return rejection(
			"unknown_target",
			`target "${value.trim().slice(0, 40)}" is not whitelisted (${LOOK_TARGETS.join(", ")})`,
			"target",
		);
	}
	return { ok: true, value: target };
}

function parsePetStateValue(value: unknown): { ok: true; value: PetState } | ActionRejection {
	if (typeof value !== "string" || value.trim().length === 0) {
		return rejection("invalid_input", "petState must be a non-empty string", "petState");
	}
	if (looksLikePathOrUrl(value)) {
		return rejection("permission_denied", "path-like or URL-like pet states are not allowed", "petState");
	}
	const token = normalizeToken(value);
	if (!token || !(PET_STATES as readonly string[]).includes(token)) {
		return rejection(
			"unknown_pet_state",
			`petState "${value.trim().slice(0, 40)}" is not one of: ${PET_STATES.join(", ")}`,
			"petState",
		);
	}
	return { ok: true, value: token as PetState };
}

/**
 * Validate a model-issued companion action request.
 *
 * Only declared actions and whitelisted parameters are accepted. Any attempt to smuggle
 * filesystem, screen, URL, input-device, shell, network, credential, or host-grant fields
 * (or prompt-text "grants") is rejected with `permission_denied`, even when paired with a
 * valid action. Never throws on malformed input.
 */
export function validateActionRequest(input: unknown): ActionValidation {
	if (!isPlainRecord(input)) {
		return rejection("invalid_input", "action request must be an object with an action field");
	}

	// Collect canonical fields first; any forbidden key wins over everything else.
	const fields = new Map<string, unknown>();
	for (const [key, value] of Object.entries(input)) {
		const canonical = canonicalFieldName(key);
		if (ALL_ACCEPTED_ACTION_FIELDS[canonical] === true) {
			if (fields.has(canonical)) {
				return rejection("invalid_input", `duplicate field "${canonical}"`, canonical);
			}
			fields.set(canonical, value);
			continue;
		}
		const problem = checkFieldName(key, ALL_ACCEPTED_ACTION_FIELDS);
		if (problem) return problem;
	}

	const rawAction = fields.get("action");
	if (rawAction === undefined) {
		return rejection("missing_parameter", "action request requires an action field", "action");
	}
	if (typeof rawAction !== "string" || rawAction.trim().length === 0) {
		return rejection("invalid_input", "action must be a non-empty string", "action");
	}
	const trimmedAction = rawAction.trim();
	if (trimmedAction.length > MAX_STRING_LENGTH) {
		return rejection("invalid_input", "action name is too long", "action");
	}
	if (looksLikePathOrUrl(trimmedAction)) {
		return rejection("permission_denied", "path-like or URL-like actions are not allowed", "action");
	}
	if (hasForbiddenActionToken(trimmedAction)) {
		return rejection(
			"permission_denied",
			`action "${trimmedAction.slice(0, 40)}" requests a forbidden capability (files, screens, URLs, input devices, shell, network, credentials, or host grants)`,
			"action",
		);
	}
	const action = normalizeAction(trimmedAction);
	if (!action) {
		return rejection(
			"unknown_action",
			`action "${trimmedAction.slice(0, 40)}" is not in the declared whitelist (${ACTIONS.join(", ")})`,
			"action",
		);
	}

	const definition = ACTION_DEFINITIONS[action];
	const accepted = new Set<string>([...Object.keys(COMMON_ACTION_FIELDS), ...definition.accepts]);
	for (const key of fields.keys()) {
		if (!accepted.has(key)) {
			return rejection("invalid_input", `field "${key}" is not accepted by action "${action}"`, key);
		}
	}

	const request: NormalizedActionRequest = { action };

	const expressionValue = fields.get("expression");
	if (expressionValue !== undefined) {
		if (!accepted.has("expression")) {
			return rejection("invalid_input", `field "expression" is not accepted by action "${action}"`, "expression");
		}
		const parsed = parseWhitelistedExpression(expressionValue);
		if (!parsed.ok) return parsed;
		request.expression = parsed.value;
	}

	const motionValue = fields.get("motion");
	if (motionValue !== undefined) {
		if (!accepted.has("motion")) {
			return rejection("invalid_input", `field "motion" is not accepted by action "${action}"`, "motion");
		}
		const parsed = parseWhitelistedMotion(motionValue);
		if (!parsed.ok) return parsed;
		request.motion = parsed.value;
	}

	const targetValue = fields.get("target");
	if (targetValue !== undefined) {
		if (!accepted.has("target")) {
			return rejection("invalid_input", `field "target" is not accepted by action "${action}"`, "target");
		}
		const parsed = parseWhitelistedTarget(targetValue);
		if (!parsed.ok) return parsed;
		request.target = parsed.value;
	}

	const petStateValue = fields.get("petState");
	if (petStateValue !== undefined) {
		if (!accepted.has("petState")) {
			return rejection("invalid_input", `field "petState" is not accepted by action "${action}"`, "petState");
		}
		const parsed = parsePetStateValue(petStateValue);
		if (!parsed.ok) return parsed;
		request.petState = parsed.value;
	}

	const textValue = fields.get("text");
	if (textValue !== undefined) {
		if (!accepted.has("text")) {
			return rejection("invalid_input", `field "text" is not accepted by action "${action}"`, "text");
		}
		if (typeof textValue !== "string") {
			return rejection("invalid_input", "text must be a string", "text");
		}
		const cleaned = sanitizePetText(textValue);
		if (cleaned !== undefined) request.text = cleaned;
	}

	const intensityValue = fields.get("intensity");
	if (intensityValue !== undefined) {
		if (typeof intensityValue !== "number" || !Number.isFinite(intensityValue)) {
			return rejection("invalid_input", "intensity must be a finite number between 0 and 1", "intensity");
		}
		request.intensity = round3(clamp(intensityValue, 0, 1));
	}

	const durationValue = fields.get("durationMs");
	if (durationValue !== undefined) {
		if (typeof durationValue !== "number" || !Number.isFinite(durationValue) || durationValue < 0) {
			return rejection("invalid_input", "durationMs must be a non-negative finite number", "durationMs");
		}
		request.durationMs = Math.min(DURATION_MAX_MS, Math.floor(durationValue));
	}

	if (definition.requires) {
		const requiredKey = definition.requires;
		if (request[requiredKey] === undefined) {
			return rejection(
				"missing_parameter",
				`action "${action}" requires "${requiredKey}"`,
				requiredKey,
			);
		}
	}

	return { ok: true, request };
}

const ALL_ACCEPTED_ACTION_FIELDS: Record<string, true> = {
	...COMMON_ACTION_FIELDS,
	expression: true,
	motion: true,
	petState: true,
	target: true,
	text: true,
};

export function actionSummaries(): ActionSummary[] {
	return ACTIONS.map(id => {
		const definition = ACTION_DEFINITIONS[id];
		return {
			id,
			summary: definition.summary,
			accepts: [...definition.accepts],
			requires: definition.requires,
			effect: { ...definition.effect },
			defaultDurationMs: definition.defaultDurationMs,
		};
	});
}

// ---------------------------------------------------------------------------
// Unified state, projections, and store
// ---------------------------------------------------------------------------

export function poseForTarget(target: LookTarget): CompanionPose {
	if (target === "left") return { yaw: -0.7, pitch: 0, roll: 0, target };
	if (target === "right") return { yaw: 0.7, pitch: 0, roll: 0, target };
	return { yaw: 0, pitch: 0, roll: 0, target };
}

export function createInitialState(options: { now?: number; mode?: CompanionMode } = {}): CompanionState {
	const rawNow = options.now;
	const now = typeof rawNow === "number" && Number.isFinite(rawNow) && rawNow >= 0 ? Math.floor(rawNow) : 0;
	const mode = options.mode && (MODES as readonly string[]).includes(options.mode) ? options.mode : "2d";
	return {
		mode,
		expression: "neutral",
		motion: "idle",
		motionSeq: 0,
		pose: { yaw: 0, pitch: 0, roll: 0, target: "none" },
		intensity: 1,
		durationMs: 0,
		pet: { state: "idle", since: now },
		revision: 0,
		lastAction: null,
		updatedAt: now,
	};
}

function petFileCopy(pet: PetStateFile): PetStateFile {
	return pet.text === undefined
		? { state: pet.state, since: pet.since }
		: { state: pet.state, text: pet.text, since: pet.since };
}

function blendFaceValue(from: number, to: number, intensity: number): number {
	return round3(from + (to - from) * intensity);
}

/** Project the unified state into the LEVEL 2D (Live2D-style) normalized view. */
export function project2D(state: CompanionState): View2D {
	const face = EXPRESSION_2D_FACE[state.expression] ?? EXPRESSION_2D_FACE.neutral;
	const intensity = clamp(Number.isFinite(state.intensity) ? state.intensity : 1, 0, 1);
	const yaw = clamp(state.pose.yaw, -1, 1);
	const pitch = clamp(state.pose.pitch, -1, 1);
	const roll = clamp(state.pose.roll, -1, 1);
	const motion = MOTION_2D[state.motion] ?? MOTION_2D.idle;
	return {
		level: "2d",
		expression: state.expression,
		expressionSlot: `expression.${state.expression}`,
		motion: state.motion,
		motionSeq: state.motionSeq,
		motionSlot: {
			name: `motion.${state.motion}`,
			group: motion.group,
			index: motion.index,
			loop: motion.loop,
		},
		intensity: round3(intensity),
		parameters: {
			angleX: round3(yaw * 30 * intensity),
			angleY: round3(pitch * 30 * intensity),
			angleZ: round3(roll * 10 * intensity),
			bodyAngleX: round3(yaw * 10 * intensity),
			eyeOpen: blendFaceValue(NEUTRAL_2D_FACE.eyeOpen, face.eyeOpen, intensity),
			mouthOpen: blendFaceValue(NEUTRAL_2D_FACE.mouthOpen, face.mouthOpen, intensity),
			mouthForm: blendFaceValue(NEUTRAL_2D_FACE.mouthForm, face.mouthForm, intensity),
			browY: blendFaceValue(NEUTRAL_2D_FACE.browY, face.browY, intensity),
		},
		pet: petFileCopy(state.pet),
	};
}

/** Project the unified state into the LEVEL 3D (VRM-style) normalized view. */
export function project3D(state: CompanionState): View3D {
	const preset = EXPRESSION_3D_PRESET[state.expression] ?? "neutral";
	const motion = MOTION_3D[state.motion] ?? MOTION_3D.idle;
	const intensity = clamp(Number.isFinite(state.intensity) ? state.intensity : 1, 0, 1);
	const yaw = clamp(state.pose.yaw, -1, 1);
	const pitch = clamp(state.pose.pitch, -1, 1);
	const roll = clamp(state.pose.roll, -1, 1);
	return {
		level: "3d",
		expression: state.expression,
		preset,
		expressionClip: preset,
		expressionWeight: round3(intensity),
		visemes: { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 },
		motion: state.motion,
		motionSeq: state.motionSeq,
		motionClip: motion.clip,
		motionLoop: motion.loop,
		pose: {
			yaw: round3(yaw),
			pitch: round3(pitch),
			roll: round3(roll),
			target: state.pose.target,
			headRotation: {
				x: round3(pitch * 15 * intensity),
				y: round3(yaw * 25 * intensity),
				z: round3(roll * 10 * intensity),
			},
		},
		pet: petFileCopy(state.pet),
	};
}

/** Project the unified state into the desktop-pet view (pet-interface state + presentation). */
export function projectPet(state: CompanionState): ViewPet {
	const presentation = PET_PRESENTATION[state.pet.state] ?? PET_PRESENTATION.idle;
	return {
		level: "pet",
		pet: petFileCopy(state.pet),
		stateFile: petFileCopy(state.pet),
		expression: state.expression,
		motion: state.motion,
		presentation: { ...presentation },
		bubble: state.pet.text ?? null,
	};
}

export function projectCompanion(state: CompanionState, level?: CompanionMode): CompanionProjection {
	if (level === "2d") return project2D(state);
	if (level === "3d") return project3D(state);
	if (level === "pet") return projectPet(state);
	if (state.mode === "3d") return project3D(state);
	if (state.mode === "pet") return projectPet(state);
	return project2D(state);
}

export function buildSnapshot(state: CompanionState, level?: CompanionMode): CompanionSnapshot {
	const resolvedLevel = level && (MODES as readonly string[]).includes(level) ? level : state.mode;
	const projections: Record<CompanionMode, CompanionProjection> = {
		"2d": project2D(state),
		"3d": project3D(state),
		pet: projectPet(state),
	};
	const stateCopy: CompanionState = {
		...state,
		pose: { ...state.pose },
		pet: petFileCopy(state.pet),
	};
	return {
		plugin: PLUGIN_ID,
		version: PLUGIN_VERSION,
		mode: state.mode,
		level: resolvedLevel,
		modes: [...MODES],
		state: stateCopy,
		view: projections[resolvedLevel],
		projections,
		petStateFile: petFileCopy(state.pet),
		whitelists: {
			modes: [...MODES],
			expressions: [...EXPRESSIONS],
			motions: [...MOTIONS],
			lookTargets: [...LOOK_TARGETS],
			actions: [...ACTIONS],
			petStates: [...PET_STATES],
		},
		actions: actionSummaries(),
		assetSlots: ASSET_SLOTS,
	};
}

function applyAction(state: CompanionState, request: NormalizedActionRequest, now: number): CompanionState {
	const definition = ACTION_DEFINITIONS[request.action];
	let expression = state.expression;
	let motion = state.motion;
	let motionSeq = state.motionSeq;
	let pose: CompanionPose = { ...state.pose };
	let intensity = request.intensity ?? state.intensity;
	let durationMs = request.durationMs ?? definition.defaultDurationMs;
	let motionAssigned = false;

	if (request.action === "set_expression") {
		expression = request.expression as CompanionExpression;
	}
	if (request.action === "play_motion") {
		motion = request.motion as CompanionMotion;
		motionAssigned = true;
		if (request.expression) expression = request.expression;
	}
	if (request.action === "look_at") {
		pose = poseForTarget(request.target as LookTarget);
	}

	let petState: PetState | undefined = definition.effect.petState;
	let textProvided = false;
	let nextText: string | undefined = state.pet.text;

	if (request.action === "set_pet_state") {
		petState = request.petState as PetState;
		textProvided = true;
		nextText = request.text;
	}

	if (petState) {
		const presentation = PET_PRESENTATION[petState] ?? PET_PRESENTATION.idle;
		expression = presentation.expression;
		motion = presentation.motion;
		motionAssigned = true;
	}
	if (definition.effect.expression) expression = definition.effect.expression;
	if (definition.effect.motion) {
		motion = definition.effect.motion;
		motionAssigned = true;
	}
	if (definition.effect.reset) {
		expression = "neutral";
		motion = "idle";
		motionAssigned = true;
		pose = { yaw: 0, pitch: 0, roll: 0, target: "none" };
		intensity = request.intensity ?? 1;
		durationMs = request.durationMs ?? 0;
		petState = "idle";
		textProvided = true;
		nextText = request.text;
	}
	if (motionAssigned) motionSeq += 1;

	let pet = petFileCopy(state.pet);
	const desiredPetState = petState ?? state.pet.state;
	const stateChanged = desiredPetState !== state.pet.state;
	const textChanged = textProvided && nextText !== state.pet.text;
	if (stateChanged || textChanged) {
		const since = Math.max(now, state.pet.since + 1);
		pet = nextText === undefined ? { state: desiredPetState, since } : { state: desiredPetState, text: nextText, since };
	}

	return {
		mode: state.mode,
		expression,
		motion,
		motionSeq,
		pose,
		intensity: round3(clamp(intensity, 0, 1)),
		durationMs,
		pet,
		revision: state.revision + 1,
		lastAction: request.action,
		updatedAt: now,
	};
}

export interface CompanionStoreOptions {
	now?: () => number;
	initialMode?: CompanionMode;
	initialState?: CompanionState;
}

export interface CompanionStore {
	getState(): CompanionState;
	snapshot(level?: CompanionMode): CompanionSnapshot;
	setMode(input: unknown): ModeOutcome;
	act(input: unknown): ActionOutcome;
	/**
	 * Accept a pet-interface state payload (e.g. from an external writer). Out-of-order
	 * writes (older `since`) are ignored; accepted writes update the pet presentation.
	 */
	setPetStateFile(raw: unknown): { accepted: boolean; pet: PetStateFile };
}

export function createCompanionStore(options: CompanionStoreOptions = {}): CompanionStore {
	const clock =
		typeof options.now === "function"
			? options.now
			: () => Date.now();
	const readNow = (): number => {
		const value = clock();
		return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
	};
	let state: CompanionState =
		options.initialState ??
		createInitialState({ now: readNow(), mode: options.initialMode ?? "2d" });

	const snapshot = (level?: CompanionMode): CompanionSnapshot => buildSnapshot(state, level);

	const setMode = (input: unknown): ModeOutcome => {
		const validation = validateModeInput(input);
		if (!validation.ok) return validation;
		const mode = validation.mode;
		if (mode !== state.mode) {
			state = {
				...state,
				mode,
				revision: state.revision + 1,
				updatedAt: readNow(),
			};
		}
		return { ok: true, mode, snapshot: snapshot() };
	};

	const act = (input: unknown): ActionOutcome => {
		const validation = validateActionRequest(input);
		if (!validation.ok) return validation;
		const next = applyAction(state, validation.request, readNow());
		state = next;
		return { ok: true, applied: { ...validation.request }, snapshot: buildSnapshot(state) };
	};

	const setPetStateFile = (raw: unknown): { accepted: boolean; pet: PetStateFile } => {
		const incoming = parsePetStateFile(raw);
		if (isPetStateStale(state.pet, incoming)) {
			return { accepted: false, pet: petFileCopy(state.pet) };
		}
		const presentation = PET_PRESENTATION[incoming.state] ?? PET_PRESENTATION.idle;
		state = {
			...state,
			expression: presentation.expression,
			motion: presentation.motion,
			motionSeq: state.motionSeq + 1,
			pet: incoming,
			revision: state.revision + 1,
			updatedAt: readNow(),
		};
		return { accepted: true, pet: petFileCopy(state.pet) };
	};

	return {
		getState: () => state,
		snapshot,
		setMode,
		act,
		setPetStateFile,
	};
}

// ---------------------------------------------------------------------------
// Localization helpers and status rows
// ---------------------------------------------------------------------------

type Translate = (key: string, fallback?: string) => string;

function translator(ctx: unknown): Translate {
	const candidate = ctx as { t?: unknown } | undefined;
	if (candidate && typeof candidate.t === "function") {
		const fn = candidate.t as Translate;
		return (key, fallback) => {
			try {
				const translated = fn(key, fallback);
				return typeof translated === "string" && translated.length > 0 ? translated : fallback ?? key;
			} catch {
				return fallback ?? key;
			}
		};
	}
	return (key, fallback) => fallback ?? key;
}

export function statusRows(
	state: CompanionState,
	t: Translate = (key, fallback) => fallback ?? key,
): Array<{ field: string; value: string }> {
	const pose = `${state.pose.target} (${round3(state.pose.yaw)}, ${round3(state.pose.pitch)}, ${round3(state.pose.roll)})`;
	return [
		{ field: t("panel.field.mode", "Mode"), value: state.mode },
		{ field: t("panel.field.expression", "Expression"), value: state.expression },
		{ field: t("panel.field.motion", "Motion"), value: state.motion },
		{ field: t("panel.field.pose", "Pose"), value: pose },
		{ field: t("panel.field.petState", "Pet state"), value: state.pet.state },
		{ field: t("panel.field.petText", "Bubble"), value: state.pet.text ?? "—" },
		{ field: t("panel.field.petSince", "Since"), value: String(state.pet.since) },
		{ field: t("panel.field.revision", "Revision"), value: String(state.revision) },
	];
}

function rejectionPayload(rejectionResult: ActionRejection): Record<string, unknown> {
	return {
		ok: false,
		code: rejectionResult.code,
		message: rejectionResult.message,
		...(rejectionResult.field === undefined ? {} : { field: rejectionResult.field }),
		allowedActions: [...ACTIONS],
	};
}

function toolErrorDetails(rejectionResult: ActionRejection): Record<string, unknown> {
	return rejectionPayload(rejectionResult);
}

// ---------------------------------------------------------------------------
// companion_performance input validation and helpers
// ---------------------------------------------------------------------------

const PERFORMANCE_FIELDS: Record<string, true> = {
	action: true,
	deltaMs: true,
	speech: true,
	text: true,
	durationMs: true,
	emotion: true,
	gaze: true,
	gesture: true,
	profile: true,
};

const PERFORMANCE_ACTION_FIELDS: Record<PerformanceAction, Record<string, true>> = {
	frame: { action: true, deltaMs: true, profile: true },
	stop: { action: true, deltaMs: true, profile: true },
	reset: { action: true, deltaMs: true, profile: true },
	speak: { action: true, deltaMs: true, speech: true, text: true, durationMs: true, profile: true },
	emotion: { action: true, deltaMs: true, emotion: true, profile: true },
	gaze: { action: true, deltaMs: true, gaze: true, profile: true },
	gesture: { action: true, deltaMs: true, gesture: true, profile: true },
};

const SPEECH_FIELDS: Record<string, true> = {
	text: true,
	startMs: true,
	durationMs: true,
	visemes: true,
	words: true,
	pauses: true,
	sentenceEnds: true,
	audioEnvelope: true,
	envelopeStepMs: true,
};

const VISEME_EVENT_FIELDS: Record<string, true> = { atMs: true, viseme: true, weight: true };
const WORD_FIELDS: Record<string, true> = {
	text: true,
	startMs: true,
	endMs: true,
	emphasis: true,
	pitch: true,
};
const PAUSE_FIELDS: Record<string, true> = { startMs: true, endMs: true };
const EMOTION_FIELDS: Record<string, true> = {
	valence: true,
	arousal: true,
	affinity: true,
	dominance: true,
};
const GESTURE_FIELDS: Record<string, true> = { id: true, intensity: true, params: true };
const PROFILE_FIELDS: Record<string, true> = {
	id: true,
	kind: true,
	parameterMap: true,
	ranges: true,
	restPose: true,
	expressionMap: true,
	visemeMap: true,
	boneMap: true,
	mirror: true,
};
const RANGE_FIELDS: Record<string, true> = { min: true, max: true };

interface ValidationOk<T> {
	ok: true;
	value: T;
}

interface ValidationError {
	ok: false;
	error: ActionRejection;
}

type Validation<T> = ValidationOk<T> | ValidationError;

type MutableEmotion = { -readonly [Key in keyof EmotionState]: EmotionState[Key] };

function valid<T>(value: T): ValidationOk<T> {
	return { ok: true, value };
}

function invalid(error: ActionRejection): ValidationError {
	return { ok: false, error };
}

function finitePerformanceNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function performanceFieldProblem(
	key: string,
	allowed: Record<string, true>,
	prefix?: string,
): ActionRejection | null {
	const problem = checkFieldName(key, allowed);
	if (!problem) return null;
	if (prefix && problem.field !== undefined) {
		return { ...problem, field: `${prefix}.${key}` };
	}
	return problem;
}

function checkPerformanceFields(
	source: Record<string, unknown>,
	allowed: Record<string, true>,
	prefix?: string,
): ActionRejection | null {
	for (const key of Object.keys(source)) {
		// Optional fields explicitly set to undefined are treated as absent.
		if (source[key] === undefined) continue;
		const problem = performanceFieldProblem(key, allowed, prefix);
		if (problem) return problem;
	}
	return null;
}

function validateFiniteNumberArray(
	value: unknown,
	field: string,
	maxLength: number,
): ActionRejection | null {
	if (!Array.isArray(value)) {
		return rejection("invalid_input", `${field} must be an array of finite numbers`, field);
	}
	if (value.length > maxLength) {
		return rejection("invalid_input", `${field} accepts at most ${maxLength} entries`, field);
	}
	for (let index = 0; index < value.length; index += 1) {
		if (finitePerformanceNumber(value[index]) === undefined) {
			return rejection("invalid_input", `${field}[${index}] must be a finite number`, field);
		}
	}
	return null;
}

function validateSpeechTimeline(value: unknown): ActionRejection | null {
	if (!isPlainRecord(value)) {
		return rejection("invalid_input", "speech must be a SpeechTimeline object", "speech");
	}
	const fieldProblem = checkPerformanceFields(value, SPEECH_FIELDS, "speech");
	if (fieldProblem) return fieldProblem;

	if (value.text !== undefined) {
		if (typeof value.text !== "string") {
			return rejection("invalid_input", "speech.text must be a string", "speech.text");
		}
		if (value.text.length > SPEECH_TEXT_MAX) {
			return rejection(
				"invalid_input",
				`speech.text exceeds ${SPEECH_TEXT_MAX} characters`,
				"speech.text",
			);
		}
	}
	if (value.startMs !== undefined) {
		const start = finitePerformanceNumber(value.startMs);
		if (start === undefined || start < 0) {
			return rejection(
				"invalid_input",
				"speech.startMs must be a non-negative finite number",
				"speech.startMs",
			);
		}
	}
	const duration = finitePerformanceNumber(value.durationMs);
	if (duration === undefined || duration <= 0 || duration > 3_600_000) {
		return rejection(
			"invalid_input",
			"speech.durationMs must be a finite number between 1 and 3600000",
			"speech.durationMs",
		);
	}
	if (value.envelopeStepMs !== undefined) {
		const step = finitePerformanceNumber(value.envelopeStepMs);
		if (step === undefined || step <= 0) {
			return rejection(
				"invalid_input",
				"speech.envelopeStepMs must be a positive finite number",
				"speech.envelopeStepMs",
			);
		}
	}

	if (value.visemes !== undefined) {
		if (!Array.isArray(value.visemes)) {
			return rejection("invalid_input", "speech.visemes must be an array", "speech.visemes");
		}
		if (value.visemes.length > 4096) {
			return rejection("invalid_input", "speech.visemes accepts at most 4096 entries", "speech.visemes");
		}
		for (let index = 0; index < value.visemes.length; index += 1) {
			const event = value.visemes[index];
			if (!isPlainRecord(event)) {
				return rejection(
					"invalid_input",
					`speech.visemes[${index}] must be an object`,
					"speech.visemes",
				);
			}
			const eventFieldProblem = checkPerformanceFields(
				event,
				VISEME_EVENT_FIELDS,
				`speech.visemes[${index}]`,
			);
			if (eventFieldProblem) return eventFieldProblem;
			const atMs = finitePerformanceNumber(event.atMs);
			if (atMs === undefined || atMs < 0) {
				return rejection(
					"invalid_input",
					`speech.visemes[${index}].atMs must be a non-negative finite number`,
					"speech.visemes",
				);
			}
			if (
				typeof event.viseme !== "string" ||
				!(VISEMES as readonly string[]).includes(event.viseme)
			) {
				return rejection(
					"invalid_input",
					`speech.visemes[${index}].viseme must be one of ${VISEMES.join(", ")}`,
					"speech.visemes",
				);
			}
			if (event.weight !== undefined && finitePerformanceNumber(event.weight) === undefined) {
				return rejection(
					"invalid_input",
					`speech.visemes[${index}].weight must be a finite number`,
					"speech.visemes",
				);
			}
		}
	}

	if (value.words !== undefined) {
		if (!Array.isArray(value.words)) {
			return rejection("invalid_input", "speech.words must be an array", "speech.words");
		}
		if (value.words.length > 2048) {
			return rejection("invalid_input", "speech.words accepts at most 2048 entries", "speech.words");
		}
		for (let index = 0; index < value.words.length; index += 1) {
			const word = value.words[index];
			if (!isPlainRecord(word)) {
				return rejection("invalid_input", `speech.words[${index}] must be an object`, "speech.words");
			}
			const wordFieldProblem = checkPerformanceFields(word, WORD_FIELDS, `speech.words[${index}]`);
			if (wordFieldProblem) return wordFieldProblem;
			if (typeof word.text !== "string") {
				return rejection(
					"invalid_input",
					`speech.words[${index}].text must be a string`,
					"speech.words",
				);
			}
			const start = finitePerformanceNumber(word.startMs);
			const end = finitePerformanceNumber(word.endMs);
			if (start === undefined || end === undefined) {
				return rejection(
					"invalid_input",
					`speech.words[${index}] requires finite startMs and endMs`,
					"speech.words",
				);
			}
			for (const key of ["emphasis", "pitch"] as const) {
				if (word[key] !== undefined && finitePerformanceNumber(word[key]) === undefined) {
					return rejection(
						"invalid_input",
						`speech.words[${index}].${key} must be a finite number`,
						"speech.words",
					);
				}
			}
		}
	}

	if (value.pauses !== undefined) {
		if (!Array.isArray(value.pauses)) {
			return rejection("invalid_input", "speech.pauses must be an array", "speech.pauses");
		}
		if (value.pauses.length > 64) {
			return rejection("invalid_input", "speech.pauses accepts at most 64 entries", "speech.pauses");
		}
		for (let index = 0; index < value.pauses.length; index += 1) {
			const pause = value.pauses[index];
			if (!isPlainRecord(pause)) {
				return rejection("invalid_input", `speech.pauses[${index}] must be an object`, "speech.pauses");
			}
			const pauseFieldProblem = checkPerformanceFields(
				pause,
				PAUSE_FIELDS,
				`speech.pauses[${index}]`,
			);
			if (pauseFieldProblem) return pauseFieldProblem;
			if (
				finitePerformanceNumber(pause.startMs) === undefined ||
				finitePerformanceNumber(pause.endMs) === undefined
			) {
				return rejection(
					"invalid_input",
					`speech.pauses[${index}] requires finite startMs and endMs`,
					"speech.pauses",
				);
			}
		}
	}

	if (value.sentenceEnds !== undefined) {
		const problem = validateFiniteNumberArray(value.sentenceEnds, "speech.sentenceEnds", 4096);
		if (problem) return problem;
	}
	if (value.audioEnvelope !== undefined) {
		const problem = validateFiniteNumberArray(value.audioEnvelope, "speech.audioEnvelope", 2048);
		if (problem) return problem;
	}
	return null;
}

function validateEmotionPatch(value: unknown): Validation<Partial<EmotionState>> {
	if (!isPlainRecord(value)) {
		return invalid(rejection("invalid_input", "emotion must be an object", "emotion"));
	}
	const fieldProblem = checkPerformanceFields(value, EMOTION_FIELDS, "emotion");
	if (fieldProblem) return invalid(fieldProblem);
	const emotion: Partial<MutableEmotion> = {};
	let count = 0;
	for (const key of Object.keys(EMOTION_FIELDS)) {
		const raw = value[key];
		if (raw === undefined) continue;
		const number = finitePerformanceNumber(raw);
		if (number === undefined) {
			return invalid(
				rejection("invalid_input", `emotion.${key} must be a finite number`, `emotion.${key}`),
			);
		}
		emotion[key as keyof MutableEmotion] = number;
		count += 1;
	}
	if (count === 0) {
		return invalid(
			rejection(
				"invalid_input",
				"emotion requires at least one of valence, arousal, affinity, dominance",
				"emotion",
			),
		);
	}
	return valid(emotion);
}

function validateGazeTargetInput(value: unknown): Validation<GazeTarget> {
	if (typeof value !== "string") {
		return invalid(rejection("invalid_input", "gaze must be a string", "gaze"));
	}
	if (looksLikePathOrUrl(value)) {
		return invalid(
			rejection("permission_denied", "path-like or URL-like gaze values are not allowed", "gaze"),
		);
	}
	const token = normalizeToken(value);
	if (!token || !isGazeTarget(token)) {
		return invalid(
			rejection(
				"invalid_input",
				`gaze must be one of camera, user, speaker, thought, screen, left, right, none`,
				"gaze",
			),
		);
	}
	return valid(token);
}

function validateGestureInput(value: unknown): Validation<GestureRequest> {
	if (!isPlainRecord(value)) {
		return invalid(rejection("invalid_input", "gesture must be an object", "gesture"));
	}
	const fieldProblem = checkPerformanceFields(value, GESTURE_FIELDS, "gesture");
	if (fieldProblem) return invalid(fieldProblem);

	if (typeof value.id !== "string") {
		return invalid(rejection("invalid_input", "gesture.id must be a string", "gesture.id"));
	}
	const token = normalizeToken(value.id);
	if (!token || !isGestureId(token)) {
		return invalid(
			rejection(
				"invalid_input",
				"gesture.id must be a declared gesture (nod, head_tilt, lean_in, lean_back, shrug, wave, point, think_pose, hand_to_chest, brow_flash)",
				"gesture.id",
			),
		);
	}

	let intensity: number | undefined;
	if (value.intensity !== undefined) {
		const number = finitePerformanceNumber(value.intensity);
		if (number === undefined) {
			return invalid(
				rejection("invalid_input", "gesture.intensity must be a finite number", "gesture.intensity"),
			);
		}
		intensity = clamp(number, 0, 1);
	}

	let params: Record<string, number> | undefined;
	if (value.params !== undefined) {
		if (!isPlainRecord(value.params)) {
			return invalid(rejection("invalid_input", "gesture.params must be an object", "gesture.params"));
		}
		const entries = Object.entries(value.params);
		if (entries.length > 24) {
			return invalid(
				rejection("invalid_input", "gesture.params accepts at most 24 entries", "gesture.params"),
			);
		}
		const sanitized: Record<string, number> = {};
		for (const [key, raw] of entries) {
			if (
				key.length === 0 ||
				key.length > 32 ||
				key === "__proto__" ||
				key === "prototype" ||
				key === "constructor" ||
				!/^[A-Za-z][A-Za-z0-9_]*$/.test(key)
			) {
				return invalid(
					rejection("invalid_input", `gesture.params key "${key.slice(0, 32)}" is invalid`, "gesture.params"),
				);
			}
			const number = finitePerformanceNumber(raw);
			if (number === undefined) {
				return invalid(
					rejection(
						"invalid_input",
						`gesture.params.${key} must be a finite number`,
						"gesture.params",
					),
				);
			}
			sanitized[key] = clamp(number, -4, 4);
		}
		params = sanitized;
	}

	const gesture: GestureRequest = {
		id: token,
		...(intensity === undefined ? {} : { intensity }),
		...(params === undefined ? {} : { params }),
	};
	return valid(gesture);
}

function validateStringMap(
	value: unknown,
	field: string,
	maxEntries = 128,
): Validation<Record<string, string>> {
	if (!isPlainRecord(value)) {
		return invalid(rejection("invalid_input", `${field} must be an object of strings`, field));
	}
	const entries = Object.entries(value);
	if (entries.length > maxEntries) {
		return invalid(rejection("invalid_input", `${field} accepts at most ${maxEntries} entries`, field));
	}
	const out: Record<string, string> = {};
	for (const [key, raw] of entries) {
		if (
			key.length === 0 ||
			key.length > 128 ||
			key === "__proto__" ||
			key === "prototype" ||
			key === "constructor"
		) {
			return invalid(rejection("invalid_input", `${field} key "${key.slice(0, 32)}" is invalid`, field));
		}
		if (typeof raw !== "string") {
			return invalid(rejection("invalid_input", `${field}.${key} must be a string`, field));
		}
		const trimmed = raw.trim();
		if (trimmed.length === 0 || trimmed.length > 160) {
			return invalid(
				rejection("invalid_input", `${field}.${key} must be a non-empty string (max 160)`, field),
			);
		}
		out[key] = trimmed;
	}
	return valid(out);
}

function validateProfileInput(value: unknown): Validation<RendererProfile | "live2d" | "vrm"> {
	if (typeof value === "string") {
		if (looksLikePathOrUrl(value)) {
			return invalid(
				rejection("permission_denied", "path-like or URL-like profiles are not allowed", "profile"),
			);
		}
		const token = normalizeToken(value);
		if (token === "live2d" || token === "2d") return valid("live2d");
		if (token === "vrm" || token === "3d") return valid("vrm");
		return invalid(
			rejection("invalid_input", 'profile must be "live2d", "vrm", or a RendererProfile object', "profile"),
		);
	}
	if (!isPlainRecord(value)) {
		return invalid(
			rejection("invalid_input", "profile must be a string or a RendererProfile object", "profile"),
		);
	}
	const fieldProblem = checkPerformanceFields(value, PROFILE_FIELDS, "profile");
	if (fieldProblem) return invalid(fieldProblem);

	if (typeof value.id !== "string") {
		return invalid(rejection("invalid_input", "profile.id must be a string", "profile.id"));
	}
	const id = value.id.trim();
	if (id.length === 0 || id.length > 120) {
		return invalid(rejection("invalid_input", "profile.id must be a non-empty string (max 120)", "profile.id"));
	}
	if (looksLikePathOrUrl(id)) {
		return invalid(
			rejection(
				"permission_denied",
				"profile ids cannot be paths or URLs; this plugin never reads model files",
				"profile.id",
			),
		);
	}
	const kind = value.kind;
	if (kind !== "live2d" && kind !== "vrm") {
		return invalid(rejection("invalid_input", 'profile.kind must be "live2d" or "vrm"', "profile.kind"));
	}

	const profile: {
		id: string;
		kind: "live2d" | "vrm";
		parameterMap?: Record<string, string>;
		ranges?: Record<string, { min: number; max: number }>;
		restPose?: Record<string, number>;
		expressionMap?: Partial<Record<string, string>>;
		visemeMap?: Partial<Record<string, readonly string[]>>;
		boneMap?: Record<string, string>;
		mirror?: boolean;
	} = { id, kind };

	if (value.parameterMap !== undefined) {
		const result = validateStringMap(value.parameterMap, "profile.parameterMap");
		if (!result.ok) return result;
		profile.parameterMap = result.value;
	}
	if (value.boneMap !== undefined) {
		const result = validateStringMap(value.boneMap, "profile.boneMap", 64);
		if (!result.ok) return result;
		profile.boneMap = result.value;
	}
	if (value.restPose !== undefined) {
		if (!isPlainRecord(value.restPose)) {
			return invalid(rejection("invalid_input", "profile.restPose must be an object", "profile.restPose"));
		}
		const entries = Object.entries(value.restPose);
		if (entries.length > 128) {
			return invalid(
				rejection("invalid_input", "profile.restPose accepts at most 128 entries", "profile.restPose"),
			);
		}
		const restPose: Record<string, number> = {};
		for (const [key, raw] of entries) {
			const number = finitePerformanceNumber(raw);
			if (
				key.length === 0 ||
				key.length > 128 ||
				key === "__proto__" ||
				key === "prototype" ||
				key === "constructor" ||
				number === undefined
			) {
				return invalid(
					rejection(
						"invalid_input",
						`profile.restPose.${key.slice(0, 32)} must be a finite number`,
						"profile.restPose",
					),
				);
			}
			restPose[key] = number;
		}
		profile.restPose = restPose;
	}
	if (value.ranges !== undefined) {
		if (!isPlainRecord(value.ranges)) {
			return invalid(rejection("invalid_input", "profile.ranges must be an object", "profile.ranges"));
		}
		const entries = Object.entries(value.ranges);
		if (entries.length > 128) {
			return invalid(
				rejection("invalid_input", "profile.ranges accepts at most 128 entries", "profile.ranges"),
			);
		}
		const ranges: Record<string, { min: number; max: number }> = {};
		for (const [key, raw] of entries) {
			if (!isPlainRecord(raw)) {
				return invalid(
					rejection("invalid_input", `profile.ranges.${key.slice(0, 32)} must be { min, max }`, "profile.ranges"),
				);
			}
			const rangeFieldProblem = checkPerformanceFields(raw, RANGE_FIELDS, `profile.ranges.${key}`);
			if (rangeFieldProblem) return invalid(rangeFieldProblem);
			const min = finitePerformanceNumber(raw.min);
			const max = finitePerformanceNumber(raw.max);
			if (
				key.length === 0 ||
				key.length > 128 ||
				key === "__proto__" ||
				key === "prototype" ||
				key === "constructor" ||
				min === undefined ||
				max === undefined
			) {
				return invalid(
					rejection(
						"invalid_input",
						`profile.ranges.${key.slice(0, 32)} requires finite min and max`,
						"profile.ranges",
					),
				);
			}
			ranges[key] = { min: Math.min(min, max), max: Math.max(min, max) };
		}
		profile.ranges = ranges;
	}
	if (value.expressionMap !== undefined) {
		const result = validateStringMap(value.expressionMap, "profile.expressionMap", 32);
		if (!result.ok) return result;
		for (const key of Object.keys(result.value)) {
			if (!isEmotionId(key)) {
				return invalid(
					rejection(
						"invalid_input",
						`profile.expressionMap key "${key.slice(0, 32)}" is not an emotion id`,
						"profile.expressionMap",
					),
				);
			}
		}
		profile.expressionMap = result.value;
	}
	if (value.visemeMap !== undefined) {
		if (!isPlainRecord(value.visemeMap)) {
			return invalid(rejection("invalid_input", "profile.visemeMap must be an object", "profile.visemeMap"));
		}
		const visemeMap: Record<string, readonly string[]> = {};
		for (const [key, raw] of Object.entries(value.visemeMap)) {
			if (!(VISEMES as readonly string[]).includes(key)) {
				return invalid(
					rejection(
						"invalid_input",
						`profile.visemeMap key "${key.slice(0, 32)}" is not a viseme`,
						"profile.visemeMap",
					),
				);
			}
			if (!Array.isArray(raw) || raw.length === 0 || raw.length > 16) {
				return invalid(
					rejection(
						"invalid_input",
						`profile.visemeMap.${key} must be a non-empty string array (max 16)`,
						"profile.visemeMap",
					),
				);
			}
			const names: string[] = [];
			for (const entry of raw) {
				if (typeof entry !== "string" || entry.trim().length === 0 || entry.length > 160) {
					return invalid(
						rejection(
							"invalid_input",
							`profile.visemeMap.${key} entries must be non-empty strings`,
							"profile.visemeMap",
						),
					);
				}
				names.push(entry.trim());
			}
			visemeMap[key] = names;
		}
		profile.visemeMap = visemeMap;
	}
	if (value.mirror !== undefined) {
		if (typeof value.mirror !== "boolean") {
			return invalid(rejection("invalid_input", "profile.mirror must be a boolean", "profile.mirror"));
		}
		profile.mirror = value.mirror;
	}

	return valid(profile as RendererProfile);
}

/** Deterministic text-duration estimate for providers that do not send timing. */
export function estimateSpeechDurationMs(text: string): number {
	const chars = Array.from(typeof text === "string" ? text.trim() : "");
	if (chars.length === 0) return 0;
	let units = 0;
	for (const char of chars) {
		if (/\s/.test(char)) units += 0.45;
		else if (/[.,!?;:…。！？；：、，]/.test(char)) units += 0.9;
		else units += 1;
	}
	return Math.min(DURATION_MAX_MS, Math.max(450, Math.round(240 + units * 64)));
}

/** Build a deterministic speech timeline from plain text. */
export function buildPerformanceSpeechTimeline(
	text: string,
	durationMs?: number,
): SpeechTimeline | null {
	const source = typeof text === "string" ? text.trim() : "";
	if (source.length === 0) return null;
	const capped = source.slice(0, SPEECH_TEXT_MAX);
	const rawDuration =
		typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs > 0
			? durationMs
			: estimateSpeechDurationMs(capped);
	const duration = clamp(Math.max(1, Math.round(rawDuration)), 1, DURATION_MAX_MS);
	return {
		text: capped,
		startMs: 0,
		durationMs: duration,
		visemes: estimateVisemes(capped, 0, duration),
	};
}

function performanceError(
	code: ActionRejection["code"],
	message: string,
	field?: string,
): { content: Array<{ type: "text"; text: string }>; details: Record<string, unknown>; isError: true } {
	const payload: Record<string, unknown> = {
		ok: false,
		code,
		message,
		...(field === undefined ? {} : { field }),
	};
	return {
		content: [{ type: "text" as const, text: JSON.stringify(payload) }],
		details: payload,
		isError: true,
	};
}

function performanceResult(details: Record<string, unknown>): {
	content: Array<{ type: "text"; text: string }>;
	details: Record<string, unknown>;
} {
	return {
		content: [{ type: "text" as const, text: JSON.stringify(details) }],
		details,
	};
}

// ---------------------------------------------------------------------------
// Extension factory
// ---------------------------------------------------------------------------

/**
 * Extension factory: registers the companion tools and the `/companion` command.
 * State is held per extension instance (per session), never module-global.
 */
export default function companionPlugin(pi: ExtensionAPI): void {
	const Type = pi.typebox.Type;
	const store = createCompanionStore();
	const t = (ctx: unknown, key: string, fallback?: string): string => translator(ctx)(key, fallback);

	// Lazily created so hosts that never use the performance tool pay nothing.
	let performanceDirector: PerformanceDirector | null = null;
	const currentPerformanceDirector = (): PerformanceDirector => {
		if (performanceDirector === null) {
			performanceDirector = createPerformanceDirector({ seed: PERFORMANCE_SEED });
		}
		return performanceDirector;
	};

	pi.registerTool({
		name: STATE_TOOL,
		label: "Companion state",
		description:
			"Inspect the companion's unified state: 2D (Live2D-style) and 3D (VRM-style) projections, pet-interface state.json shape, whitelists, actions, and user-provided asset slots. With view=status returns declarative list rows.",
		approval: "read",
		parameters: Type.Object({
			view: Type.Optional(
				Type.String({ description: "snapshot (default) or status rows for the declarative list panel" }),
			),
			level: Type.Optional(
				Type.String({ description: "Optional projection override: 2d, 3d, or pet (does not change the stored mode)" }),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			// Validate the query object without throwing on malformed input.
			let viewRaw: unknown;
			let levelRaw: unknown;
			if (params !== undefined && params !== null) {
				if (!isPlainRecord(params)) {
					const payload = toolErrorDetails(
						rejection("invalid_input", "state query must be an object"),
					);
					return {
						content: [{ type: "text" as const, text: JSON.stringify(payload) }],
						details: payload,
						isError: true,
					};
				}
				const allowed = new Set(["view", "level"]);
				for (const [key, value] of Object.entries(params)) {
					const problem = checkFieldName(key, allowed);
					if (problem) {
						const payload = toolErrorDetails(problem);
						return {
							content: [{ type: "text" as const, text: JSON.stringify(payload) }],
							details: payload,
							isError: true,
						};
					}
					if (key === "view") viewRaw = value;
					if (key === "level") levelRaw = value;
				}
			}

			let view: "snapshot" | "status" = "snapshot";
			if (viewRaw !== undefined) {
				if (typeof viewRaw !== "string" || !["snapshot", "status"].includes(viewRaw.trim().toLowerCase())) {
					const payload = toolErrorDetails(
						rejection("invalid_input", 'view must be "snapshot" or "status"', "view"),
					);
					return {
						content: [{ type: "text" as const, text: JSON.stringify(payload) }],
						details: payload,
						isError: true,
					};
				}
				view = viewRaw.trim().toLowerCase() as "snapshot" | "status";
			}

			let level: CompanionMode | undefined;
			if (levelRaw !== undefined) {
				if (typeof levelRaw !== "string") {
					const payload = toolErrorDetails(rejection("invalid_input", "level must be a string", "level"));
					return {
						content: [{ type: "text" as const, text: JSON.stringify(payload) }],
						details: payload,
						isError: true,
					};
				}
				if (looksLikePathOrUrl(levelRaw)) {
					const payload = toolErrorDetails(
						rejection("permission_denied", "path-like or URL-like levels are not allowed", "level"),
					);
					return {
						content: [{ type: "text" as const, text: JSON.stringify(payload) }],
						details: payload,
						isError: true,
					};
				}
				const normalized = normalizeMode(levelRaw);
				if (!normalized) {
					const payload = toolErrorDetails(
						rejection("invalid_mode", `unknown level "${levelRaw.trim().slice(0, 40)}"; expected ${MODES.join(", ")}`, "level"),
					);
					return {
						content: [{ type: "text" as const, text: JSON.stringify(payload) }],
						details: payload,
						isError: true,
					};
				}
				level = normalized;
			}

			if (view === "status") {
				const rows = statusRows(store.getState(), translator(ctx));
				const details = { rows };
				return {
					content: [{ type: "text" as const, text: JSON.stringify(details) }],
					details,
				};
			}

			const snapshot = store.snapshot(level);
			return {
				content: [{ type: "text" as const, text: JSON.stringify(snapshot) }],
				details: snapshot,
			};
		},
	});

	pi.registerTool({
		name: MODE_TOOL,
		label: "Companion mode",
		description:
			"Select the companion mode: 2d (Live2D-style), 3d (VRM-style), or pet. Rejects unknown modes and forbidden capability fields.",
		approval: "write",
		parameters: Type.Object({
			mode: Type.String({ description: "Companion mode: 2d, 3d, or pet" }),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const outcome = store.setMode(params);
			if (!outcome.ok) {
				const payload = toolErrorDetails(outcome);
				return {
					content: [{ type: "text" as const, text: JSON.stringify(payload) }],
					details: payload,
					isError: true,
				};
			}
			const details = { ok: true as const, mode: outcome.mode, snapshot: outcome.snapshot };
			const message = t(ctx, "command.modeChanged", "Companion mode → {mode}").replace("{mode}", outcome.mode);
			return {
				content: [{ type: "text" as const, text: JSON.stringify({ ...details, message }) }],
				details,
			};
		},
	});

	pi.registerTool({
		name: ACTION_TOOL,
		label: "Companion action",
		description: `Apply one declared companion action (${ACTIONS.join(", ")}). Only whitelisted expressions/motions/targets/pet states are accepted; filesystem, screen, URL, input-device, shell, network, credential, and host-grant requests are rejected.`,
		approval: "write",
		parameters: Type.Object({
			action: Type.String({ description: `Declared action: ${ACTIONS.join(" | ")}` }),
			expression: Type.Optional(Type.String({ description: `Whitelisted expression: ${EXPRESSIONS.join(" | ")}` })),
			motion: Type.Optional(Type.String({ description: `Whitelisted motion: ${MOTIONS.join(" | ")}` })),
			petState: Type.Optional(Type.String({ description: `Pet-interface state: ${PET_STATES.join(" | ")}` })),
			target: Type.Optional(Type.String({ description: `Look target: ${LOOK_TARGETS.join(" | ")}` })),
			text: Type.Optional(Type.String({ description: "Optional single-line bubble text (set_pet_state only; truncated)" })),
			intensity: Type.Optional(Type.Number({ description: "Optional strength 0..1" })),
			durationMs: Type.Optional(Type.Number({ description: "Optional duration in ms (0..30000)" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
			const outcome = store.act(params);
			if (!outcome.ok) {
				const payload = toolErrorDetails(outcome);
				return {
					content: [{ type: "text" as const, text: JSON.stringify(payload) }],
					details: payload,
					isError: true,
				};
			}
			const details = {
				ok: true as const,
				action: outcome.applied.action,
				applied: outcome.applied,
				snapshot: outcome.snapshot,
			};
			return {
				content: [{ type: "text" as const, text: JSON.stringify(details) }],
				details,
			};
		},
	});

	pi.registerTool({
		name: ASSETS_TOOL,
		label: "Companion assets",
		description:
			"Return the user-provided asset-slot contract for Live2D (2D), VRM (3D), and pet packs. This plugin never downloads, fetches, or reads assets.",
		approval: "read",
		parameters: Type.Object({}),
		async execute() {
			const details = { ok: true as const, assetSlots: ASSET_SLOTS };
			return {
				content: [{ type: "text" as const, text: JSON.stringify(details) }],
				details,
			};
		},
	});

	pi.registerTool({
		name: PERFORMANCE_TOOL,
		label: "Companion performance",
		description: `Drive the deterministic performance director (${PERFORMANCE_ACTIONS.join(", ")}) and return a renderer-neutral frame plus Live2D/VRM adapter mappings. Optional RendererProfile objects remap channels, but the tool never reads model files, uses the network, or grants permissions.`,
		approval: "write",
		parameters: Type.Object({
			action: Type.String({ description: `Action: ${PERFORMANCE_ACTIONS.join(" | ")}` }),
			deltaMs: Type.Optional(
				Type.Number({ description: "Tick delta in milliseconds (0..1000; default 16.7 for frame, 0 for mutators)" }),
			),
			speech: Type.Optional(
				Type.Any({
					description:
						"SpeechTimeline object ({ text?, startMs, durationMs, visemes?, words?, pauses?, sentenceEnds?, audioEnvelope?, envelopeStepMs? })",
				}),
			),
			text: Type.Optional(Type.String({ description: "Text used to build a deterministic speech timeline when speech is absent" })),
			durationMs: Type.Optional(
				Type.Number({ description: "Speech duration when building from text (1..30000; omitted uses a text estimate)" }),
			),
			emotion: Type.Optional(
				Type.Object({
					valence: Type.Optional(Type.Number({ description: "-1..1" })),
					arousal: Type.Optional(Type.Number({ description: "-1..1" })),
					affinity: Type.Optional(Type.Number({ description: "-1..1" })),
					dominance: Type.Optional(Type.Number({ description: "-1..1" })),
				}),
			),
			gaze: Type.Optional(
				Type.String({ description: "camera | user | speaker | thought | screen | left | right | none" }),
			),
			gesture: Type.Optional(
				Type.Object({
					id: Type.String({
						description:
							"nod | head_tilt | lean_in | lean_back | shrug | wave | point | think_pose | hand_to_chest | brow_flash",
					}),
					intensity: Type.Optional(Type.Number({ description: "0..1" })),
					params: Type.Optional(Type.Any({ description: "Optional numeric gesture parameters" })),
				}),
			),
			profile: Type.Optional(
				Type.Any({
					description:
						'"live2d", "vrm", or a RendererProfile object ({ id, kind, parameterMap?, ranges?, restPose?, expressionMap?, visemeMap?, boneMap?, mirror? })',
				}),
			),
		}),
		async execute(_toolCallId, rawParams, _signal, _onUpdate, _ctx) {
			try {
				if (!isPlainRecord(rawParams)) {
					return performanceError("invalid_input", "performance parameters must be an object");
				}
				const fieldProblem = checkPerformanceFields(rawParams, PERFORMANCE_FIELDS);
				if (fieldProblem) {
					return performanceError(fieldProblem.code, fieldProblem.message, fieldProblem.field);
				}
				if (typeof rawParams.action !== "string") {
					return performanceError("missing_parameter", "action is required", "action");
				}
				const actionToken = normalizeToken(rawParams.action);
				if (!actionToken || !(PERFORMANCE_ACTIONS as readonly string[]).includes(actionToken)) {
					return performanceError(
						"invalid_input",
						`action must be one of ${PERFORMANCE_ACTIONS.join(", ")}`,
						"action",
					);
				}
				const action = actionToken as PerformanceAction;
				const actionFieldProblem = checkPerformanceFields(
					rawParams,
					PERFORMANCE_ACTION_FIELDS[action],
				);
				if (actionFieldProblem) {
					return performanceError(
						actionFieldProblem.code,
						actionFieldProblem.message,
						actionFieldProblem.field,
					);
				}

				let deltaMs: number | undefined;
				if (rawParams.deltaMs !== undefined) {
					const number = finitePerformanceNumber(rawParams.deltaMs);
					if (number === undefined || number < 0 || number > PERFORMANCE_MAX_DELTA_MS) {
						return performanceError(
							"invalid_input",
							`deltaMs must be a finite number between 0 and ${PERFORMANCE_MAX_DELTA_MS}`,
							"deltaMs",
						);
					}
					deltaMs = number;
				}

				let requestedDuration: number | undefined;
				if (rawParams.durationMs !== undefined) {
					const number = finitePerformanceNumber(rawParams.durationMs);
					if (number === undefined || number < 1 || number > DURATION_MAX_MS) {
						return performanceError(
							"invalid_input",
							`durationMs must be a finite number between 1 and ${DURATION_MAX_MS}`,
							"durationMs",
						);
					}
					requestedDuration = number;
				}

				if (rawParams.text !== undefined) {
					if (typeof rawParams.text !== "string") {
						return performanceError("invalid_input", "text must be a string", "text");
					}
					if (rawParams.text.length > SPEECH_TEXT_MAX) {
						return performanceError(
							"invalid_input",
							`text exceeds ${SPEECH_TEXT_MAX} characters`,
							"text",
						);
					}
				}

				let profile: RendererProfile | "live2d" | "vrm" | undefined;
				if (rawParams.profile !== undefined) {
					const profileValidation = validateProfileInput(rawParams.profile);
					if (!profileValidation.ok) {
						const problem = profileValidation.error;
						return performanceError(problem.code, problem.message, problem.field);
					}
					profile = profileValidation.value;
				}

				let director = currentPerformanceDirector();
				switch (action) {
					case "frame":
						break;
					case "speak": {
						if (rawParams.speech !== undefined) {
							const speechProblem = validateSpeechTimeline(rawParams.speech);
							if (speechProblem) {
								return performanceError(
									speechProblem.code,
									speechProblem.message,
									speechProblem.field,
								);
							}
							const speechPayload = rawParams.speech as Record<string, unknown>;
							director.speak({ ...speechPayload } as SpeechTimeline);
						} else {
							const textValue = rawParams.text;
							if (typeof textValue !== "string") {
								return performanceError(
									"missing_parameter",
									"speak requires either a speech timeline or non-empty text",
									"text",
								);
							}
							const timeline = buildPerformanceSpeechTimeline(textValue, requestedDuration);
							if (!timeline) {
								return performanceError(
									"missing_parameter",
									"speak requires either a speech timeline or non-empty text",
									"text",
								);
							}
							director.speak(timeline);
						}
						break;
					}
					case "emotion": {
						if (rawParams.emotion === undefined) {
							return performanceError(
								"missing_parameter",
								"emotion action requires an emotion object",
								"emotion",
							);
						}
						const emotionValidation = validateEmotionPatch(rawParams.emotion);
						if (!emotionValidation.ok) {
							const problem = emotionValidation.error;
							return performanceError(problem.code, problem.message, problem.field);
						}
						director.setEmotion(emotionValidation.value);
						break;
					}
					case "gaze": {
						if (rawParams.gaze === undefined) {
							return performanceError(
								"missing_parameter",
								"gaze action requires a gaze target",
								"gaze",
							);
						}
						const gazeValidation = validateGazeTargetInput(rawParams.gaze);
						if (!gazeValidation.ok) {
							const problem = gazeValidation.error;
							return performanceError(problem.code, problem.message, problem.field);
						}
						director.setGaze(gazeValidation.value);
						break;
					}
					case "gesture": {
						if (rawParams.gesture === undefined) {
							return performanceError(
								"missing_parameter",
								"gesture action requires a gesture object",
								"gesture",
							);
						}
						const gestureValidation = validateGestureInput(rawParams.gesture);
						if (!gestureValidation.ok) {
							const problem = gestureValidation.error;
							return performanceError(problem.code, problem.message, problem.field);
						}
						director.requestGesture(gestureValidation.value);
						break;
					}
					case "stop":
						director.stopSpeaking();
						break;
					case "reset":
						performanceDirector = createPerformanceDirector({ seed: PERFORMANCE_SEED });
						director = performanceDirector;
						break;
				}

				const frame = director.tick(
					deltaMs ?? (action === "frame" ? PERFORMANCE_DEFAULT_DELTA_MS : 0),
				);
				const state = director.snapshot();
				const details: Record<string, unknown> = { ok: true, action, frame };
				if (profile === "live2d") {
					details.live2d = mapFrameToLive2D(frame);
				} else if (profile === "vrm") {
					details.vrm = mapFrameToVRM(frame);
				} else {
					const profileObject = typeof profile === "object" ? profile : undefined;
					details.live2d = mapFrameToLive2D(frame, profileObject);
					details.vrm = mapFrameToVRM(frame, profileObject);
				}
				details.state = state;
				return performanceResult(details);
			} catch (error) {
				const message =
					error instanceof Error && error.message
						? error.message.slice(0, 200)
						: "unexpected performance failure";
				return performanceError("invalid_input", `companion_performance failed: ${message}`);
			}
		},
	});

	pi.registerCommand(COMMAND, {
		description:
			"Show or control the companion: status | mode <2d|3d|pet> | pet <state> [text] | expr <name> | motion <name> | look <target> | greet|agree|disagree|think|cheer|reset | assets",
		handler: async (args, ctx) => {
			const say = (message: string, level?: "info" | "warning" | "error"): void => {
				try {
					ctx.ui.notify(message, level);
				} catch {
					// A host without UI still gets the state mutation; notifications are best-effort.
				}
			};
			const notifyRejection = (rejectionResult: ActionRejection): void => {
				const detail = t(ctx, `error.${rejectionResult.code}`, rejectionResult.message);
				const line = t(ctx, "command.rejected", "Companion rejected ({code}): {message}")
					.replace("{code}", rejectionResult.code)
					.replace("{message}", rejectionResult.message);
				say(line, rejectionResult.code === "permission_denied" ? "error" : "warning");
				if (detail !== rejectionResult.message) {
					say(detail, rejectionResult.code === "permission_denied" ? "error" : "warning");
				}
			};
			const applyActionCommand = (request: Record<string, unknown>): void => {
				const outcome = store.act(request);
				if (!outcome.ok) {
					notifyRejection(outcome);
					return;
				}
				const state = outcome.snapshot.state;
				say(
					t(
						ctx,
						"command.actionApplied",
						"Companion action: {action} (expression={expression}, motion={motion}, pet={pet})",
					)
						.replace("{action}", outcome.applied.action)
						.replace("{expression}", state.expression)
						.replace("{motion}", state.motion)
						.replace("{pet}", state.pet.state),
				);
			};

			const tokens = String(args ?? "")
				.trim()
				.split(/\s+/)
				.filter(Boolean);
			const sub = (tokens[0] ?? "status").toLowerCase();
			const rest = tokens.slice(1);

			if (sub === "status" || sub === "") {
				const state = store.getState();
				say(
					t(ctx, "command.status", "Companion: mode={mode} · expression={expression} · motion={motion} · pet={pet}")
						.replace("{mode}", state.mode)
						.replace("{expression}", state.expression)
						.replace("{motion}", state.motion)
						.replace("{pet}", state.pet.state),
				);
				if (state.pet.text) {
					say(t(ctx, "command.bubble", "Bubble: {text}").replace("{text}", state.pet.text));
				}
				return;
			}

			if (sub === "mode") {
				if (rest.length === 0) {
					say(t(ctx, "command.missingArgument", "Missing argument for /companion {subcommand}").replace("{subcommand}", "mode"), "warning");
					return;
				}
				const outcome = store.setMode({ mode: rest[0] });
				if (!outcome.ok) {
					notifyRejection(outcome);
					return;
				}
				say(t(ctx, "command.modeChanged", "Companion mode → {mode}").replace("{mode}", outcome.mode));
				return;
			}

			if (sub === "pet") {
				if (rest.length === 0) {
					say(t(ctx, "command.missingArgument", "Missing argument for /companion {subcommand}").replace("{subcommand}", "pet"), "warning");
					return;
				}
				const request: Record<string, unknown> = { action: "set_pet_state", petState: rest[0] };
				if (rest.length > 1) request.text = rest.slice(1).join(" ");
				applyActionCommand(request);
				return;
			}

			if (sub === "expr") {
				if (rest.length === 0) {
					say(t(ctx, "command.missingArgument", "Missing argument for /companion {subcommand}").replace("{subcommand}", "expr"), "warning");
					return;
				}
				applyActionCommand({ action: "set_expression", expression: rest[0] });
				return;
			}

			if (sub === "motion") {
				if (rest.length === 0) {
					say(t(ctx, "command.missingArgument", "Missing argument for /companion {subcommand}").replace("{subcommand}", "motion"), "warning");
					return;
				}
				applyActionCommand({ action: "play_motion", motion: rest[0] });
				return;
			}

			if (sub === "look") {
				if (rest.length === 0) {
					say(t(ctx, "command.missingArgument", "Missing argument for /companion {subcommand}").replace("{subcommand}", "look"), "warning");
					return;
				}
				applyActionCommand({ action: "look_at", target: rest[0] });
				return;
			}

			if (sub === "action") {
				if (rest.length === 0) {
					say(t(ctx, "command.missingArgument", "Missing argument for /companion {subcommand}").replace("{subcommand}", "action"), "warning");
					return;
				}
				applyActionCommand({ action: rest[0] });
				return;
			}

			if (sub === "assets") {
				say(t(ctx, "command.assets", "Companion asset slots are user-provided. Nothing is downloaded or read by this plugin."));
				return;
			}

			if ((ACTIONS as readonly string[]).includes(sub)) {
				applyActionCommand({ action: sub });
				return;
			}

			say(
				t(
					ctx,
					"command.usage",
					"Usage: /companion status | mode <2d|3d|pet> | pet <state> [text] | expr <name> | motion <name> | look <target> | greet|agree|disagree|think|cheer|reset | assets",
				),
				"warning",
			);
		},
	});
}
