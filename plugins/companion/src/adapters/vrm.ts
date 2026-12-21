/**
 * VRM adapter for the renderer-neutral companion performance layer.
 *
 * The adapter only maps a `PerformanceFrame` to VRM channel values. It never
 * imports a VRM/three.js runtime, touches the network or filesystem, or renders
 * anything: hosts feed `expressions`, `visemes`, `bones`, and `lookAt` to their
 * own VRM implementation.
 *
 * Defaults follow the VRM 1.0 humanoid bone names and preset expression names.
 * `thinking`, `shy`, and `excited` have no VRM preset of their own, so they use
 * custom expression names with the same spelling; a `RendererProfile` can remap
 * them to model-specific expressions. Micro-expression channels are likewise
 * additive custom expressions. `parameterMap` can remap those channels and the
 * standard `blink` expression (`brow`, `cheek`, `eyeSquint`, `mouthAsymmetry`,
 * `blink`).
 */

import {
	EMOTIONS,
	VISEMES,
	clamp,
	clamp01,
	type EmotionId,
	type PerformanceFrame,
	type RendererProfile,
	type Viseme,
	type VRMBoneRotation,
	type VRMChannelValues,
} from "../performance/types.ts";

// ---------------------------------------------------------------------------
// Default channel maps
// ---------------------------------------------------------------------------

/** Emotion -> VRM expression channel. All names are valid VRM 1.0 expressions. */
export const DEFAULT_VRM_EXPRESSION_MAP: Readonly<Record<EmotionId, string>> =
	Object.freeze({
		neutral: "neutral",
		happy: "happy",
		sad: "sad",
		angry: "angry",
		surprised: "surprised",
		relaxed: "relaxed",
		thinking: "thinking",
		shy: "shy",
		excited: "excited",
	});

const MICRO_KEYS = ["brow", "cheek", "eyeSquint", "mouthAsymmetry"] as const;
type MicroKey = (typeof MICRO_KEYS)[number];

/**
 * Micro-expression channels. They are additive, unit-range expression weights;
 * profiles may point them at existing preset expressions via `parameterMap`.
 * The director's micro targets are signed, but VRM expression weights are not,
 * so the negative direction clamps to zero (the emotion preset carries it).
 */
export const DEFAULT_VRM_MICRO_MAP: Readonly<Record<MicroKey, string>> =
	Object.freeze({
		brow: "brow",
		cheek: "cheek",
		eyeSquint: "eyeSquint",
		mouthAsymmetry: "mouthAsymmetry",
	});

const BONE_KEYS = [
	"head",
	"neck",
	"spine",
	"chest",
	"leftShoulder",
	"rightShoulder",
	"leftUpperArm",
	"rightUpperArm",
	"leftLowerArm",
	"rightLowerArm",
	"leftHand",
	"rightHand",
] as const;
type BoneKey = (typeof BONE_KEYS)[number];

/** Semantic bone -> VRM 1.0 humanoid bone name. */
export const DEFAULT_VRM_BONE_MAP: Readonly<Record<BoneKey, string>> =
	Object.freeze({
		head: "head",
		neck: "neck",
		spine: "spine",
		chest: "chest",
		leftShoulder: "leftShoulder",
		rightShoulder: "rightShoulder",
		leftUpperArm: "leftUpperArm",
		rightUpperArm: "rightUpperArm",
		leftLowerArm: "leftLowerArm",
		rightLowerArm: "rightLowerArm",
		leftHand: "leftHand",
		rightHand: "rightHand",
	});

// ---------------------------------------------------------------------------
// Calibration limits and profile normalization
// ---------------------------------------------------------------------------

/** Hard safety limit for every Euler component, in degrees. */
const MAX_BONE_DEGREES = 30;

/** Input rotations beyond this are treated as malformed rather than trusted. */
const MAX_INPUT_DEGREES = 90;

/**
 * `GazeFrame` carries explicit neck yaw/pitch, so those values are used as-is.
 * It has no `neckRoll`, so the neck carries a small share of head roll.
 */
const NECK_ROLL_FOLLOW_RATIO = 0.4;

/** Jaw opening additionally drives the `aa` viseme so speech reads even when
 *  the host only supplies jaw motion. */
const JAW_TO_AA_GAIN = 0.6;

const FORBIDDEN_CHANNEL_NAMES = {
	["__proto__"]: true,
	prototype: true,
	constructor: true,
} as const;

interface NormalizedRange {
	readonly min: number;
	readonly max: number;
}

interface NormalizedVRMProfile {
	readonly expressionMap: Readonly<Record<EmotionId, string>>;
	readonly microMap: Readonly<Record<MicroKey, string>>;
	readonly blinkChannel: string;
	readonly boneMap: Readonly<Record<BoneKey, string>>;
	readonly ranges: Readonly<Record<string, NormalizedRange>>;
	readonly mirror: boolean;
}

/** Public adapter surface; one normalized profile can serve many frames. */
export interface VRMAdapter {
	mapFrame(frame: PerformanceFrame): VRMChannelValues;
}

/** Read one named field without letting a primitive or hostile getter escape. */
function readField(source: unknown, key: string): unknown {
	if (source === null || typeof source !== "object") return undefined;
	try {
		return (source as Record<string, unknown>)[key];
	} catch {
		return undefined;
	}
}

/** Boundary parser for profile calibration maps; arrays and primitives are empty. */
function readEntries(value: unknown): Array<[string, unknown]> {
	if (value === null || typeof value !== "object") return [];
	try {
		return Array.isArray(value) ? [] : Object.entries(value);
	} catch {
		return [];
	}
}

function finiteNumber(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function unit(value: unknown): number {
	const number = finiteNumber(value);
	return number === null ? 0 : clamp01(number);
}

function signedUnit(value: unknown): number {
	const number = finiteNumber(value);
	return number === null ? 0 : clamp(number, -1, 1);
}

/** A non-finite input becomes 0; huge but finite inputs are capped early. */
function inputDegrees(value: unknown): number {
	const number = finiteNumber(value);
	return number === null ? 0 : clamp(number, -MAX_INPUT_DEGREES, MAX_INPUT_DEGREES);
}

/** Reject empty, overlong, control-character, or prototype-polluting names. */
function safeChannelName(value: unknown, fallback: string): string {
	if (typeof value !== "string") return fallback;
	const name = value.trim();
	if (name.length === 0 || name.length > 64) return fallback;
	if (Object.prototype.hasOwnProperty.call(FORBIDDEN_CHANNEL_NAMES, name)) {
		return fallback;
	}
	for (let index = 0; index < name.length; index += 1) {
		const code = name.charCodeAt(index);
		if (code < 32 || code === 127) return fallback;
	}
	return name;
}

function normalizeRange(value: unknown): NormalizedRange | null {
	const rawMin = finiteNumber(readField(value, "min"));
	const rawMax = finiteNumber(readField(value, "max"));
	if (rawMin === null || rawMax === null) return null;
	const min = clamp(Math.min(rawMin, rawMax), -MAX_BONE_DEGREES, MAX_BONE_DEGREES);
	const max = clamp(Math.max(rawMin, rawMax), -MAX_BONE_DEGREES, MAX_BONE_DEGREES);
	return { min, max };
}

/**
 * Normalize untrusted profile data. Malformed maps, ranges, names, and getters
 * fall back to defaults; this function never throws.
 */
function normalizeProfile(profile?: RendererProfile): NormalizedVRMProfile {
	const expressionMap: Record<EmotionId, string> = { ...DEFAULT_VRM_EXPRESSION_MAP };
	const microMap: Record<MicroKey, string> = { ...DEFAULT_VRM_MICRO_MAP };
	const boneMap: Record<BoneKey, string> = { ...DEFAULT_VRM_BONE_MAP };
	const ranges: Record<string, NormalizedRange> = {};
	let mirror = false;

	const rawExpressionMap = readField(profile, "expressionMap");
	for (const emotion of EMOTIONS) {
		expressionMap[emotion] = safeChannelName(
			readField(rawExpressionMap, emotion),
			expressionMap[emotion],
		);
	}

	const rawParameterMap = readField(profile, "parameterMap");
	for (const key of MICRO_KEYS) {
		microMap[key] = safeChannelName(
			readField(rawParameterMap, key),
			microMap[key],
		);
	}
	const blinkChannel = safeChannelName(
		readField(rawParameterMap, "blink"),
		"blink",
	);

	const rawBoneMap = readField(profile, "boneMap");
	for (const key of BONE_KEYS) {
		boneMap[key] = safeChannelName(readField(rawBoneMap, key), boneMap[key]);
	}

	for (const [rawKey, rawRange] of readEntries(readField(profile, "ranges"))) {
		const key = safeChannelName(rawKey, "");
		if (key.length === 0) continue;
		const range = normalizeRange(rawRange);
		if (range !== null) ranges[key] = range;
	}

	const rawMirror = readField(profile, "mirror");
	if (typeof rawMirror === "boolean") mirror = rawMirror;

	return { expressionMap, microMap, blinkChannel, boneMap, ranges, mirror };
}

// ---------------------------------------------------------------------------
// Expressions
// ---------------------------------------------------------------------------

const ROUND_FACTOR = 10_000;

/** Round for stable output; normalize `-0` to `0`. */
function round4(value: number): number {
	if (!Number.isFinite(value)) return 0;
	const rounded = Math.round(value * ROUND_FACTOR) / ROUND_FACTOR;
	return rounded === 0 ? 0 : rounded;
}

/** Apply a profile range to an expression/viseme weight, intersected with 0..1. */
function clampWeightToRange(
	value: number,
	channel: string,
	profile: NormalizedVRMProfile,
): number {
	const range = profile.ranges[channel];
	if (range === undefined) return value;
	const min = Math.max(0, range.min);
	const max = Math.min(1, range.max);
	return max < min ? value : clamp(value, min, max);
}

function ensureChannel(record: Record<string, number>, key: string): void {
	if (!Object.prototype.hasOwnProperty.call(record, key)) record[key] = 0;
}

function addChannel(record: Record<string, number>, key: string, value: number): void {
	const current = Object.prototype.hasOwnProperty.call(record, key)
		? record[key]
		: 0;
	record[key] = clamp01(current + value);
}

const GESTURE_PARAM_ALIASES: Readonly<Record<string, readonly string[]>> = {
	raise: ["raise", "lift", "amount", "amplitude", "intensity"],
	amount: ["amount", "amplitude", "intensity"],
	chest: ["chest"],
	bend: ["bend", "curve"],
	reach: ["reach", "distance", "extend"],
	swing: ["swing", "side", "direction"],
	side: ["side", "direction"],
	depth: ["depth", "amplitude", "amount"],
	angle: ["angle", "tilt"],
	cycles: ["cycles", "count"],
};

function readGestureOptional(
	params: unknown,
	name: string,
	min: number,
	max: number,
): number | null {
	const keys = GESTURE_PARAM_ALIASES[name] ?? [name];
	for (const key of keys) {
		const value = finiteNumber(readField(params, key));
		if (value !== null) return clamp(value, min, max);
	}
	return null;
}

function readGestureNumber(
	params: unknown,
	name: string,
	fallback: number,
	min: number,
	max: number,
): number {
	return readGestureOptional(params, name, min, max) ?? fallback;
}

function readGestureParam(
	params: unknown,
	name: string,
	fallback: number,
): number {
	return readGestureNumber(params, name, fallback, -1, 1);
}

function applyEmotionFallback(
	emotionWeights: number[],
	frame: PerformanceFrame,
): void {
	// A frame normally carries pre-blended weights. If it does not, recover the
	// target/intensity pair so a valid expression still reaches the renderer.
	const expression = frame?.expression;
	const target = expression?.target;
	const targetIndex = EMOTIONS.findIndex((emotion) => emotion === target);
	const intensity = unit(expression?.intensity);
	if (targetIndex >= 0 && EMOTIONS[targetIndex] !== "neutral" && intensity > 0) {
		emotionWeights[targetIndex] = intensity;
		emotionWeights[0] = Math.max(emotionWeights[0], 1 - intensity);
		return;
	}
	emotionWeights[0] = 1;
}

function buildExpressions(
	frame: PerformanceFrame,
	profile: NormalizedVRMProfile,
): Record<string, number> {
	const out: Record<string, number> = {};
	const expression = frame?.expression;
	const weights = readField(expression, "weights");
	const micro = readField(expression, "micro");

	const emotionWeights: number[] = [];
	let total = 0;
	for (const emotion of EMOTIONS) {
		const weight = unit(readField(weights, emotion));
		emotionWeights.push(weight);
		total += weight;
	}
	if (total <= 0) applyEmotionFallback(emotionWeights, frame);

	// Stable channel order: mapped emotions, micro channels, then blink.
	for (const emotion of EMOTIONS) {
		ensureChannel(out, profile.expressionMap[emotion]);
	}
	for (const key of MICRO_KEYS) ensureChannel(out, profile.microMap[key]);
	ensureChannel(out, profile.blinkChannel);

	for (let index = 0; index < EMOTIONS.length; index += 1) {
		addChannel(
			out,
			profile.expressionMap[EMOTIONS[index]],
			emotionWeights[index],
		);
	}

	for (const key of MICRO_KEYS) {
		addChannel(out, profile.microMap[key], unit(readField(micro, key)));
	}

	// A brow-flash gesture rides the brow micro channel rather than inventing a
	// separate expression channel.
	const gesture = frame?.gesture;
	if (gesture?.id === "brow_flash") {
		const weight = unit(gesture.weight);
		const params = readField(gesture, "params");
		const lift = readGestureParam(params, "raise", 0.85);
		addChannel(out, profile.microMap.brow, weight * Math.max(0, lift) * 0.6);
	}

	// `GazeFrame.blink` is lid openness (1 = open), while the VRM `blink`
	// expression weight is closure (1 = closed).
	const blink = finiteNumber(frame?.gaze?.blink);
	addChannel(out, profile.blinkChannel, blink === null ? 0 : 1 - clamp01(blink));

	for (const key of Object.keys(out)) {
		out[key] = round4(
			clampWeightToRange(clamp01(out[key]), key, profile),
		);
	}
	return out;
}

// ---------------------------------------------------------------------------
// Visemes
// ---------------------------------------------------------------------------

function buildVisemes(
	frame: PerformanceFrame,
	profile: NormalizedVRMProfile,
): Record<Viseme, number> {
	const mouth = frame?.mouth;
	const weights = readField(mouth, "visemeWeights");
	const out = {} as Record<Viseme, number>;

	for (const viseme of VISEMES) {
		out[viseme] = unit(readField(weights, viseme));
	}

	out.aa = clamp01(out.aa + unit(mouth?.jaw) * JAW_TO_AA_GAIN);
	for (const viseme of VISEMES) {
		out[viseme] = clampWeightToRange(out[viseme], viseme, profile);
	}

	let total = 0;
	for (const viseme of VISEMES) total += out[viseme];
	if (total > 1) {
		const scale = 1 / total;
		for (const viseme of VISEMES) out[viseme] *= scale;
	} else if (total <= 0) {
		out.sil = 1;
	}

	for (const viseme of VISEMES) out[viseme] = round4(clamp01(out[viseme]));

	// Rounding can push the total just above one. Trim the largest channel so
	// the adapter's sum bound is strict, not approximate.
	let roundedTotal = 0;
	for (const viseme of VISEMES) roundedTotal += out[viseme];
	if (roundedTotal > 1) {
		let largest: Viseme = VISEMES[0];
		for (const viseme of VISEMES) {
			if (out[viseme] > out[largest]) largest = viseme;
		}
		out[largest] = Math.max(
			0,
			Math.floor((out[largest] - (roundedTotal - 1)) * ROUND_FACTOR) /
				ROUND_FACTOR,
		);
	}
	return out;
}

// ---------------------------------------------------------------------------
// Bones
// ---------------------------------------------------------------------------

interface MutableRotation {
	x: number;
	y: number;
	z: number;
}

function createBoneRotations(): Record<BoneKey, MutableRotation> {
	const rotations = {} as Record<BoneKey, MutableRotation>;
	for (const key of BONE_KEYS) rotations[key] = { x: 0, y: 0, z: 0 };
	return rotations;
}

function addDegrees(
	rotations: Record<BoneKey, MutableRotation>,
	key: BoneKey,
	x = 0,
	y = 0,
	z = 0,
): void {
	const rotation = rotations[key];
	rotation.x += x;
	rotation.y += y;
	rotation.z += z;
}

function applyGaze(
	frame: PerformanceFrame,
	rotations: Record<BoneKey, MutableRotation>,
): void {
	const gaze = frame?.gaze;
	const headYaw = inputDegrees(gaze?.headYaw);
	const headPitch = inputDegrees(gaze?.headPitch);
	const headRoll = inputDegrees(gaze?.headRoll);
	const neckYaw = inputDegrees(gaze?.neckYaw);
	const neckPitch = inputDegrees(gaze?.neckPitch);

	addDegrees(rotations, "head", headPitch, headYaw, headRoll);
	addDegrees(
		rotations,
		"neck",
		neckPitch,
		neckYaw,
		headRoll * NECK_ROLL_FOLLOW_RATIO,
	);
}

function applyBody(
	frame: PerformanceFrame,
	rotations: Record<BoneKey, MutableRotation>,
): void {
	const body = frame?.body;
	const breath = signedUnit(body?.breath);
	const swayX = signedUnit(body?.swayX);
	const swayY = signedUnit(body?.swayY);
	const lean = signedUnit(body?.lean);
	const shoulderL = signedUnit(body?.shoulderL);
	const shoulderR = signedUnit(body?.shoulderR);
	const chest = signedUnit(body?.chest);

	addDegrees(
		rotations,
		"spine",
		lean * 4 + swayY * 1.5 + breath * 0.6,
		swayX * 1.2,
		swayX * 3,
	);
	addDegrees(
		rotations,
		"chest",
		-breath * 1.5 + chest * 2.5 + swayY * 0.8,
		swayX,
		swayX * 1.2,
	);
	addDegrees(rotations, "leftShoulder", 0, 0, shoulderL * 5);
	addDegrees(rotations, "rightShoulder", 0, 0, -shoulderR * 5);
}

function applyGesture(
	frame: PerformanceFrame,
	rotations: Record<BoneKey, MutableRotation>,
): void {
	const gesture = frame?.gesture;
	if (!gesture) return;
	const weight = unit(gesture.weight);
	if (weight <= 0) return;
	const params = readField(gesture, "params");

	switch (gesture.id) {
		case "nod": {
			const depth = Math.max(0, readGestureParam(params, "depth", 1));
			addDegrees(rotations, "head", 7 * weight * depth);
			addDegrees(rotations, "neck", 2 * weight * depth);
			break;
		}
		case "head_tilt": {
			const tilt = readGestureNumber(params, "angle", 9, -30, 30);
			addDegrees(rotations, "head", 0, 0, tilt * weight);
			addDegrees(rotations, "neck", 0, 0, tilt * 0.35 * weight);
			break;
		}
		case "lean_in": {
			const amount = Math.max(0, readGestureParam(params, "amount", 0.55));
			const chest = Math.max(0, readGestureParam(params, "chest", 0.3));
			addDegrees(rotations, "spine", 5 * weight * amount);
			addDegrees(rotations, "chest", 3 * weight * chest);
			break;
		}
		case "lean_back": {
			const amount = Math.max(0, readGestureParam(params, "amount", 0.45));
			addDegrees(rotations, "spine", -5 * weight * amount);
			addDegrees(rotations, "chest", -3 * weight * amount);
			break;
		}
		case "shrug": {
			const lift = Math.max(0, readGestureParam(params, "raise", 0.65));
			addDegrees(rotations, "leftShoulder", 0, 0, 9 * weight * lift);
			addDegrees(rotations, "rightShoulder", 0, 0, -9 * weight * lift);
			addDegrees(rotations, "leftUpperArm", 0, 0, 4 * weight * lift);
			addDegrees(rotations, "rightUpperArm", 0, 0, -4 * weight * lift);
			break;
		}
		case "wave": {
			const amplitude = Math.max(0, readGestureParam(params, "raise", 0.8));
			const bend = Math.max(0, readGestureParam(params, "bend", 1));
			const cycles = readGestureNumber(params, "cycles", 0, 0, 8);
			const explicitSwing = readGestureOptional(params, "swing", -1, 1);
			const progress = unit(gesture.progress);
			const swing =
				explicitSwing ??
				(cycles > 0
					? Math.sin(progress * cycles * Math.PI * 2)
					: 0.5);
			const sway = swing * amplitude;
			addDegrees(
				rotations,
				"rightShoulder",
				0,
				0,
				-10 * weight * amplitude,
			);
			addDegrees(
				rotations,
				"rightUpperArm",
				0,
				6 * weight * sway,
				-24 * weight * amplitude,
			);
			addDegrees(
				rotations,
				"rightLowerArm",
				0,
				0,
				-16 * weight * bend,
			);
			addDegrees(
				rotations,
				"rightHand",
				0,
				4 * weight * sway,
				-8 * weight * sway,
			);
			break;
		}
		case "point": {
			const reach = Math.max(0, readGestureParam(params, "reach", 1));
			const side = readGestureParam(params, "side", 1) < 0 ? -1 : 1;
			if (side < 0) {
				addDegrees(rotations, "leftShoulder", 0, 0, 6 * weight * reach);
				addDegrees(rotations, "leftUpperArm", 16 * weight * reach);
				addDegrees(rotations, "leftLowerArm", -5 * weight * reach);
				addDegrees(rotations, "leftHand", 4 * weight * reach);
			} else {
				addDegrees(rotations, "rightShoulder", 0, 0, -6 * weight * reach);
				addDegrees(rotations, "rightUpperArm", 16 * weight * reach);
				addDegrees(rotations, "rightLowerArm", -5 * weight * reach);
				addDegrees(rotations, "rightHand", 4 * weight * reach);
			}
			break;
		}
		case "think_pose": {
			const raise = Math.max(0, readGestureParam(params, "raise", 1));
			const bend = Math.max(0, readGestureParam(params, "bend", 1));
			const tilt = readGestureNumber(params, "angle", 7, -30, 30);
			addDegrees(rotations, "rightUpperArm", 0, 0, -15 * weight * raise);
			addDegrees(rotations, "rightLowerArm", 0, 0, -24 * weight * bend);
			addDegrees(rotations, "rightHand", 0, 0, 5 * weight);
			addDegrees(rotations, "head", 2 * weight, 0, tilt * weight);
			addDegrees(rotations, "neck", 0, 0, tilt * 0.35 * weight);
			break;
		}
		case "hand_to_chest": {
			const side = readGestureParam(params, "side", -1) < 0 ? -1 : 1;
			const sign = side < 0 ? 1 : -1;
			const upperArm: BoneKey =
				side < 0 ? "leftUpperArm" : "rightUpperArm";
			const lowerArm: BoneKey =
				side < 0 ? "leftLowerArm" : "rightLowerArm";
			const hand: BoneKey = side < 0 ? "leftHand" : "rightHand";
			addDegrees(rotations, upperArm, 0, 0, 8 * weight * sign);
			addDegrees(rotations, lowerArm, 0, 0, 16 * weight * sign);
			addDegrees(rotations, hand, 0, 0, -6 * weight * sign);
			break;
		}
		default:
			// `brow_flash` has no bone channel; it is applied to expressions.
			break;
	}
}

function mirrorRotations(rotations: Record<BoneKey, MutableRotation>): void {
	const swap = (left: BoneKey, right: BoneKey): void => {
		const temporary = rotations[left];
		rotations[left] = rotations[right];
		rotations[right] = temporary;
	};
	swap("leftShoulder", "rightShoulder");
	swap("leftUpperArm", "rightUpperArm");
	swap("leftLowerArm", "rightLowerArm");
	swap("leftHand", "rightHand");

	for (const key of BONE_KEYS) {
		rotations[key].y = -rotations[key].y;
		rotations[key].z = -rotations[key].z;
	}
}

function clampBoneComponent(
	value: number,
	semantic: BoneKey,
	mapped: string,
	profile: NormalizedVRMProfile,
): number {
	const range = profile.ranges[semantic] ?? profile.ranges[mapped];
	if (range !== undefined) return clamp(value, range.min, range.max);
	return clamp(value, -MAX_BONE_DEGREES, MAX_BONE_DEGREES);
}

function buildBones(
	frame: PerformanceFrame,
	profile: NormalizedVRMProfile,
): Record<string, VRMBoneRotation> {
	const rotations = createBoneRotations();
	applyGaze(frame, rotations);
	applyBody(frame, rotations);
	applyGesture(frame, rotations);
	if (profile.mirror) mirrorRotations(rotations);

	const bones: Record<string, VRMBoneRotation> = {};
	for (const key of BONE_KEYS) {
		const mapped = profile.boneMap[key];
		const rotation = rotations[key];
		const x = clampBoneComponent(rotation.x, key, mapped, profile);
		const y = clampBoneComponent(rotation.y, key, mapped, profile);
		const z = clampBoneComponent(rotation.z, key, mapped, profile);
		const existing = bones[mapped];
		if (existing === undefined) {
			bones[mapped] = { x: round4(x), y: round4(y), z: round4(z) };
		} else {
			// Profile aliases may merge several semantic bones into one channel.
			bones[mapped] = {
				x: round4(clamp(existing.x + x, -MAX_BONE_DEGREES, MAX_BONE_DEGREES)),
				y: round4(clamp(existing.y + y, -MAX_BONE_DEGREES, MAX_BONE_DEGREES)),
				z: round4(clamp(existing.z + z, -MAX_BONE_DEGREES, MAX_BONE_DEGREES)),
			};
		}
	}
	return bones;
}

// ---------------------------------------------------------------------------
// Look-at targets
// ---------------------------------------------------------------------------

interface LookAtPoint {
	readonly x: number;
	readonly y: number;
	readonly z: number;
}

// Eye-relative target positions in metres. Front/side targets are close enough
// to read as eye contact; the screen target sits farther away.
const LOOK_AT_FRONT: LookAtPoint = { x: 0, y: 1.45, z: 1.2 };
const LOOK_AT_THOUGHT: LookAtPoint = { x: -0.22, y: 1.55, z: 1.1 };
const LOOK_AT_SCREEN: LookAtPoint = { x: 0, y: 1.4, z: 2.6 };
const LOOK_AT_LEFT: LookAtPoint = { x: -0.65, y: 1.42, z: 1.2 };
const LOOK_AT_RIGHT: LookAtPoint = { x: 0.65, y: 1.42, z: 1.2 };

function buildLookAt(
	frame: PerformanceFrame,
	profile: NormalizedVRMProfile,
): { readonly x: number; readonly y: number; readonly z: number } | null {
	let point: LookAtPoint | null;
	switch (frame?.gaze?.target) {
		case "camera":
		case "user":
		case "speaker":
			point = LOOK_AT_FRONT;
			break;
		case "thought":
			point = LOOK_AT_THOUGHT;
			break;
		case "screen":
			point = LOOK_AT_SCREEN;
			break;
		case "left":
			point = LOOK_AT_LEFT;
			break;
		case "right":
			point = LOOK_AT_RIGHT;
			break;
		default:
			point = null;
			break;
	}
	if (point === null) return null;
	return {
		x: round4(profile.mirror ? -point.x : point.x),
		y: point.y,
		z: point.z,
	};
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

function mapFrameWithProfile(
	frame: PerformanceFrame,
	profile: NormalizedVRMProfile,
): VRMChannelValues {
	return {
		expressions: buildExpressions(frame, profile),
		visemes: buildVisemes(frame, profile),
		bones: buildBones(frame, profile),
		lookAt: buildLookAt(frame, profile),
	};
}

/** Map one frame using an optional model calibration profile. */
export function mapFrameToVRM(
	frame: PerformanceFrame,
	profile?: RendererProfile,
): VRMChannelValues {
	return mapFrameWithProfile(frame, normalizeProfile(profile));
}

/**
 * Create a reusable adapter. Profile normalization happens once, so a render
 * loop can call `mapFrame` without re-reading or re-validating calibration data.
 */
export function createVRMAdapter(profile?: RendererProfile): VRMAdapter {
	const normalized = normalizeProfile(profile);
	return {
		mapFrame: (frame: PerformanceFrame): VRMChannelValues =>
			mapFrameWithProfile(frame, normalized),
	};
}
