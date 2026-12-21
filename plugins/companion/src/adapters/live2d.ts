/**
 * Live2D renderer adapter.
 *
 * Maps a renderer-neutral `PerformanceFrame` onto standard Cubism parameter
 * ids. A `RendererProfile` may remap those ids, constrain them with per-model
 * ranges, seed a rest pose, or mirror the model. The adapter is intentionally
 * dependency-free: it never imports a renderer, touches the network, or reads
 * files. It only returns finite numeric channel values.
 */
import type {
	EmotionId,
	GestureId,
	Live2DChannelValues,
	PerformanceFrame,
	RendererProfile,
	Viseme,
} from "../performance/types.ts";

export interface Live2DAdapter {
	mapFrame(frame: PerformanceFrame): Live2DChannelValues;
}

type ParameterSlot =
	| "headYaw"
	| "headPitch"
	| "headRoll"
	| "bodyX"
	| "bodyY"
	| "bodyZ"
	| "eyeLOpen"
	| "eyeROpen"
	| "eyeX"
	| "eyeY"
	| "browLeftY"
	| "browRightY"
	| "browLeftAngle"
	| "browRightAngle"
	| "mouthOpen"
	| "mouthForm"
	| "visemeAa"
	| "visemeIh"
	| "visemeOu"
	| "visemeEe"
	| "visemeOh"
	| "cheek"
	| "breath"
	| "armLeft"
	| "armRight"
	| "handLeft"
	| "handRight";

const PARAMETER_SLOTS: readonly ParameterSlot[] = [
	"headYaw",
	"headPitch",
	"headRoll",
	"bodyX",
	"bodyY",
	"bodyZ",
	"eyeLOpen",
	"eyeROpen",
	"eyeX",
	"eyeY",
	"browLeftY",
	"browRightY",
	"browLeftAngle",
	"browRightAngle",
	"mouthOpen",
	"mouthForm",
	"visemeAa",
	"visemeIh",
	"visemeOu",
	"visemeEe",
	"visemeOh",
	"cheek",
	"breath",
	"armLeft",
	"armRight",
	"handLeft",
	"handRight",
];

/** Standard Cubism parameter id for each semantic channel. */
const DEFAULT_PARAMETER: Record<ParameterSlot, string> = {
	headYaw: "ParamAngleX",
	headPitch: "ParamAngleY",
	headRoll: "ParamAngleZ",
	bodyX: "ParamBodyAngleX",
	bodyY: "ParamBodyAngleY",
	bodyZ: "ParamBodyAngleZ",
	eyeLOpen: "ParamEyeLOpen",
	eyeROpen: "ParamEyeROpen",
	eyeX: "ParamEyeBallX",
	eyeY: "ParamEyeBallY",
	browLeftY: "ParamBrowLY",
	browRightY: "ParamBrowRY",
	browLeftAngle: "ParamBrowLAngle",
	browRightAngle: "ParamBrowRAngle",
	mouthOpen: "ParamMouthOpenY",
	mouthForm: "ParamMouthForm",
	visemeAa: "ParamA",
	visemeIh: "ParamI",
	visemeOu: "ParamU",
	visemeEe: "ParamE",
	visemeOh: "ParamO",
	cheek: "ParamCheek",
	breath: "ParamBreath",
	armLeft: "ParamArmL",
	armRight: "ParamArmR",
	handLeft: "ParamHandL",
	handRight: "ParamHandR",
};

/**
 * Extra `parameterMap` keys accepted for a channel. Canonical semantic names
 * come first, then common aliases, then the standard Cubism id. Keeping the
 * standard id as an alias means both `{ headYaw: "X" }` and
 * `{ ParamAngleX: "X" }` work.
 */
const PARAMETER_ALIASES: Record<ParameterSlot, readonly string[]> = {
	headYaw: ["headYaw", "head.yaw", "angleX"],
	headPitch: ["headPitch", "head.pitch", "angleY"],
	headRoll: ["headRoll", "head.roll", "angleZ"],
	bodyX: ["bodyX", "body.swayX", "swayX", "lean"],
	bodyY: ["bodyY", "body.swayY", "swayY"],
	bodyZ: ["bodyZ", "body.chest", "chest"],
	eyeLOpen: ["eyeLOpen", "eyeLeftOpen", "blink", "eyeOpen", "eye.open"],
	eyeROpen: ["eyeROpen", "eyeRightOpen", "blink", "eyeOpen", "eye.open"],
	eyeX: ["eyeX", "eyeBallX", "eyeballX", "gaze.x"],
	eyeY: ["eyeY", "eyeBallY", "eyeballY", "gaze.y"],
	browLeftY: ["browLeftY", "browLeft", "browY", "brow"],
	browRightY: ["browRightY", "browRight", "browY", "brow"],
	browLeftAngle: ["browLeftAngle", "browAngle", "browAngles"],
	browRightAngle: ["browRightAngle", "browAngle", "browAngles"],
	mouthOpen: ["mouthOpen", "mouth.open"],
	mouthForm: ["mouthForm", "mouth.form"],
	visemeAa: ["visemeAa", "viseme.aa", "aa"],
	visemeIh: ["visemeIh", "viseme.ih", "ih"],
	visemeOu: ["visemeOu", "viseme.ou", "ou"],
	visemeEe: ["visemeEe", "viseme.ee", "ee"],
	visemeOh: ["visemeOh", "viseme.oh", "oh"],
	cheek: ["cheek"],
	breath: ["breath"],
	armLeft: ["armLeft", "armL", "leftArm", "ParamArmLA"],
	armRight: ["armRight", "armR", "rightArm", "ParamArmRA"],
	handLeft: ["handLeft", "handL", "leftHand"],
	handRight: ["handRight", "handR", "rightHand"],
};

const VISEME_ORDER: readonly Viseme[] = ["sil", "aa", "ih", "ou", "ee", "oh"];

const VISEME_SLOT: Record<Exclude<Viseme, "sil">, ParameterSlot> = {
	aa: "visemeAa",
	ih: "visemeIh",
	ou: "visemeOu",
	ee: "visemeEe",
	oh: "visemeOh",
};

const ARM_SLOTS: readonly ParameterSlot[] = ["armLeft", "armRight", "handLeft", "handRight"];

/** Live2D X/Z rotations and lateral eye movement flip with the model. */
const MIRRORED_SLOTS: Partial<Record<ParameterSlot, true>> = {
	headYaw: true,
	headRoll: true,
	bodyX: true,
	bodyZ: true,
	eyeX: true,
};

interface NumericRange {
	readonly min: number;
	readonly max: number;
}

interface SlotBinding {
	readonly parameter: string;
	/** True when `parameterMap` selected the parameter instead of the default. */
	readonly explicit: boolean;
	readonly rest: number | undefined;
}

interface ResolvedProfile {
	readonly bindings: Record<ParameterSlot, SlotBinding>;
	readonly ranges: ReadonlyMap<string, NumericRange>;
	readonly restBase: ReadonlyMap<string, number>;
	readonly visemeParameters: Record<Viseme, readonly string[]>;
	readonly mirror: boolean;
}

interface BrowShape {
	readonly lift: number;
	readonly angle: number;
}

/**
 * Normalized expression deltas for the brows. `micro.brow` from the frame is
 * added to the lift, so renderers keep per-frame detail on top of the emotion.
 */
const EXPRESSION_BROW: Record<EmotionId, BrowShape> = {
	neutral: { lift: 0, angle: 0 },
	happy: { lift: 0.2, angle: 0.05 },
	sad: { lift: -0.2, angle: 0.35 },
	angry: { lift: -0.3, angle: -0.45 },
	surprised: { lift: 0.5, angle: 0 },
	relaxed: { lift: 0.05, angle: 0 },
	thinking: { lift: -0.1, angle: -0.2 },
	shy: { lift: -0.1, angle: 0.25 },
	excited: { lift: 0.3, angle: 0.05 },
};

const NEUTRAL_BROW: BrowShape = { lift: 0, angle: 0 };

type PoseOffsets = Partial<Record<ParameterSlot, number>>;

/**
 * Gesture amplitudes in destination-parameter units. The director's gesture
 * weight scales each offset; unlisted gestures (for example `think_pose`) do
 * not move the standard face parameters.
 */
const GESTURE_POSE: Partial<Record<GestureId, PoseOffsets>> = {
	nod: { headPitch: -8 },
	head_tilt: { headRoll: 8 },
	lean_in: { bodyX: 4 },
	lean_back: { bodyX: -4 },
	shrug: { bodyY: 2, bodyZ: 3 },
	wave: { armRight: 15, handRight: 10 },
	point: { armRight: 12, handRight: 6 },
	hand_to_chest: { armLeft: 18, handLeft: 10 },
};

function ownValue(source: unknown, key: string): unknown {
	if (source === null || typeof source !== "object") return undefined;
	const record = source as Record<string, unknown>;
	return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

function finiteOr(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function finiteOrUndefined(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function normalizeParameterName(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const name = value.trim();
	return name ? name : undefined;
}

function clampToRange(value: number, range: NumericRange): number {
	return Math.min(Math.max(value, range.min), range.max);
}

function mappedParameter(parameterMap: Record<string, unknown> | undefined, slot: ParameterSlot): string | undefined {
	const keys = [...PARAMETER_ALIASES[slot], DEFAULT_PARAMETER[slot]];
	for (const key of keys) {
		const name = normalizeParameterName(ownValue(parameterMap, key));
		if (name) return name;
	}
	return undefined;
}

function parseRanges(source: unknown): Map<string, NumericRange> {
	const ranges = new Map<string, NumericRange>();
	const rawRanges = ownValue(source, "ranges");
	if (rawRanges === null || typeof rawRanges !== "object" || Array.isArray(rawRanges)) return ranges;
	for (const [rawName, rawRange] of Object.entries(rawRanges)) {
		const name = normalizeParameterName(rawName);
		if (!name) continue;
		const first = finiteOrUndefined(ownValue(rawRange, "min"));
		const second = finiteOrUndefined(ownValue(rawRange, "max"));
		if (first === undefined || second === undefined) continue;
		ranges.set(name, { min: Math.min(first, second), max: Math.max(first, second) });
	}
	return ranges;
}

function parseRestPose(source: unknown): Map<string, number> {
	const rest = new Map<string, number>();
	const rawRest = ownValue(source, "restPose");
	if (rawRest === null || typeof rawRest !== "object" || Array.isArray(rawRest)) return rest;
	for (const [rawName, rawValue] of Object.entries(rawRest)) {
		const name = normalizeParameterName(rawName);
		if (!name) continue;
		const value = finiteOrUndefined(rawValue);
		if (value === undefined) continue;
		rest.set(name, value);
	}
	return rest;
}

function parseVisemeParameters(
	visemeMap: unknown,
	bindings: Record<ParameterSlot, SlotBinding>,
): Record<Viseme, readonly string[]> {
	const result = {} as Record<Viseme, readonly string[]>;
	for (const viseme of VISEME_ORDER) {
		if (viseme === "sil") {
			result.sil = [];
			continue;
		}
		const mapped = ownValue(visemeMap, viseme);
		if (Array.isArray(mapped)) {
			const names: string[] = [];
			const seen = new Set<string>();
			for (const entry of mapped) {
				const name = normalizeParameterName(entry);
				if (!name || seen.has(name)) continue;
				seen.add(name);
				names.push(name);
			}
			if (names.length > 0) {
				result[viseme] = names;
				continue;
			}
		}
		result[viseme] = [bindings[VISEME_SLOT[viseme]].parameter];
	}
	return result;
}

function resolveProfileUnsafe(profile: RendererProfile | undefined): ResolvedProfile {
	const rawParameterMap = ownValue(profile, "parameterMap");
	const parameterMap =
		rawParameterMap !== null && typeof rawParameterMap === "object" && !Array.isArray(rawParameterMap)
			? (rawParameterMap as Record<string, unknown>)
			: undefined;
	const rawVisemeMap = ownValue(profile, "visemeMap");
	const parsedRest = parseRestPose(profile);

	const bindings = {} as Record<ParameterSlot, SlotBinding>;
	const consumedRest = new Set<string>();
	for (const slot of PARAMETER_SLOTS) {
		const mapped = mappedParameter(parameterMap, slot);
		const parameter = mapped ?? DEFAULT_PARAMETER[slot];
		const candidates = [parameter, PARAMETER_ALIASES[slot][0], DEFAULT_PARAMETER[slot]];
		let rest: number | undefined;
		for (const candidate of candidates) {
			if (!parsedRest.has(candidate)) continue;
			consumedRest.add(candidate);
			if (rest === undefined) rest = parsedRest.get(candidate);
		}
		bindings[slot] = { parameter, explicit: mapped !== undefined, rest };
	}

	const restBase = new Map<string, number>();
	for (const [name, value] of parsedRest) {
		if (consumedRest.has(name)) continue;
		restBase.set(name, value);
	}
	for (const slot of PARAMETER_SLOTS) {
		const binding = bindings[slot];
		if (binding.rest !== undefined) restBase.set(binding.parameter, binding.rest);
	}

	return {
		bindings,
		ranges: parseRanges(profile),
		restBase,
		visemeParameters: parseVisemeParameters(rawVisemeMap, bindings),
		mirror: ownValue(profile, "mirror") === true,
	};
}

function resolveProfile(profile: RendererProfile | undefined): ResolvedProfile {
	try {
		return resolveProfileUnsafe(profile);
	} catch {
		// A hostile profile object (throwing getters/proxies) must still produce
		// a usable neutral adapter rather than failing at render time.
		return resolveProfileUnsafe(undefined);
	}
}

function writeSlot(
	parameters: Map<string, number>,
	config: ResolvedProfile,
	slot: ParameterSlot,
	value: number,
): void {
	const binding = config.bindings[slot];
	const signed = config.mirror && MIRRORED_SLOTS[slot] === true ? -value : value;
	const range =
		config.ranges.get(binding.parameter) ??
		config.ranges.get(DEFAULT_PARAMETER[slot]) ??
		config.ranges.get(PARAMETER_ALIASES[slot][0]);
	parameters.set(binding.parameter, range ? clampToRange(signed, range) : signed);
}

function writeViseme(
	parameters: Map<string, number>,
	config: ResolvedProfile,
	viseme: Exclude<Viseme, "sil">,
	weight: number,
): void {
	const slot = VISEME_SLOT[viseme];
	const fallback = DEFAULT_PARAMETER[slot];
	for (const parameter of config.visemeParameters[viseme]) {
		const range =
			config.ranges.get(parameter) ??
			config.ranges.get(fallback) ??
			config.ranges.get(PARAMETER_ALIASES[slot][0]);
		parameters.set(parameter, range ? clampToRange(weight, range) : weight);
	}
}

export function mapFrameToLive2D(frame: PerformanceFrame, profile?: RendererProfile): Live2DChannelValues {
	return createLive2DAdapter(profile).mapFrame(frame);
}

function gestureOffset(pose: PoseOffsets | undefined, weight: number, slot: ParameterSlot): number {
	const amplitude = pose?.[slot];
	return amplitude === undefined ? 0 : amplitude * weight;
}

function mapFrameWithProfile(frame: PerformanceFrame, config: ResolvedProfile): Live2DChannelValues {
	const expression = frame?.expression;
	const gaze = frame?.gaze;
	const body = frame?.body;
	const mouth = frame?.mouth;
	const gesture = frame?.gesture;

	const intensity = Math.min(Math.max(finiteOr(expression?.intensity, 0), 0), 1);
	const target = expression?.target;
	const browShape =
		typeof target === "string" && Object.prototype.hasOwnProperty.call(EXPRESSION_BROW, target)
			? EXPRESSION_BROW[target as EmotionId]
			: NEUTRAL_BROW;
	const microBrow = finiteOr(expression?.micro?.brow, 0);
	const microCheek = finiteOr(expression?.micro?.cheek, 0);

	const gestureWeight = Math.min(Math.max(finiteOr(gesture?.weight, 0), 0), 1);
	const gesturePose =
		gesture && Object.prototype.hasOwnProperty.call(GESTURE_POSE, gesture.id)
			? GESTURE_POSE[gesture.id]
			: undefined;

	const parameters = new Map<string, number>(config.restBase);

	writeSlot(parameters, config, "headYaw", finiteOr(gaze?.headYaw, 0));
	writeSlot(
		parameters,
		config,
		"headPitch",
		finiteOr(gaze?.headPitch, 0) + gestureOffset(gesturePose, gestureWeight, "headPitch"),
	);
	writeSlot(
		parameters,
		config,
		"headRoll",
		finiteOr(gaze?.headRoll, 0) + gestureOffset(gesturePose, gestureWeight, "headRoll"),
	);

	writeSlot(
		parameters,
		config,
		"bodyX",
		finiteOr(body?.swayX, 0) +
			finiteOr(body?.lean, 0) +
			gestureOffset(gesturePose, gestureWeight, "bodyX"),
	);
	writeSlot(
		parameters,
		config,
		"bodyY",
		finiteOr(body?.swayY, 0) + gestureOffset(gesturePose, gestureWeight, "bodyY"),
	);
	writeSlot(
		parameters,
		config,
		"bodyZ",
		finiteOr(body?.lean, 0) +
			finiteOr(body?.chest, 0) +
			gestureOffset(gesturePose, gestureWeight, "bodyZ"),
	);

	const blink = finiteOr(gaze?.blink, 1);
	writeSlot(parameters, config, "eyeLOpen", blink);
	writeSlot(parameters, config, "eyeROpen", blink);
	writeSlot(parameters, config, "eyeX", finiteOr(gaze?.eyeX, 0));
	writeSlot(parameters, config, "eyeY", finiteOr(gaze?.eyeY, 0));

	const browY = microBrow + browShape.lift * intensity;
	const browAngle = browShape.angle * intensity;
	writeSlot(parameters, config, "browLeftY", browY);
	writeSlot(parameters, config, "browRightY", browY);
	writeSlot(parameters, config, "browLeftAngle", browAngle);
	writeSlot(parameters, config, "browRightAngle", browAngle);

	writeSlot(parameters, config, "mouthOpen", finiteOr(mouth?.mouthOpen, 0));
	writeSlot(parameters, config, "mouthForm", finiteOr(mouth?.mouthForm, 0));
	for (const viseme of VISEME_ORDER) {
		if (viseme === "sil") continue;
		writeViseme(parameters, config, viseme, finiteOr(mouth?.visemeWeights?.[viseme], 0));
	}
	writeSlot(parameters, config, "cheek", microCheek);
	writeSlot(parameters, config, "breath", finiteOr(body?.breath, 0));

	// Arm channels only exist for models whose profile declares them. Emitting
	// their rest value each frame (not only during an arm gesture) also resets
	// the previous gesture in the renderer.
	for (const slot of ARM_SLOTS) {
		const binding = config.bindings[slot];
		if (!binding.explicit) continue;
		writeSlot(parameters, config, slot, (binding.rest ?? 0) + gestureOffset(gesturePose, gestureWeight, slot));
	}

	// Profile ranges are a final safety net for mapped and rest-only parameters,
	// and the finite check keeps malformed arithmetic from reaching a renderer.
	for (const [parameter, value] of parameters) {
		const safe = Number.isFinite(value) ? value : 0;
		const range = config.ranges.get(parameter);
		parameters.set(parameter, range ? clampToRange(safe, range) : safe);
	}

	return { parameters: Object.fromEntries(parameters) };
}

export function createLive2DAdapter(profile?: RendererProfile): Live2DAdapter {
	const config = resolveProfile(profile);
	return {
		mapFrame(frame: PerformanceFrame): Live2DChannelValues {
			return mapFrameWithProfile(frame, config);
		},
	};
}
