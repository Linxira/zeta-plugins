/**
 * Authored gesture atoms.
 *
 * A gesture is a short authored clip with anticipation, stroke, hold, and
 * release segments. Adapters consume the semantic id plus phase/progress/weight
 * and animate their own rig; this module only owns timing, blending, cooldowns,
 * and parameter overrides. Automatic triggers come from speech prosody and
 * sentence boundaries, never from a random timer.
 */

import {
	GESTURE_IDS,
	type EmotionId,
	type GestureFrame,
	type GestureId,
	type GesturePhase,
	type GestureRequest,
} from "./types.ts";
import {
	clamp,
	clamp01,
	createSeededRandom,
	easeInOutSine,
	easeOutCubic,
	finiteOr,
	type SeededRandom,
} from "./math.ts";

export type GestureTrigger = "sentence" | "emphasis" | "pause";

export interface GestureAtom {
	readonly id: GestureId;
	readonly durationMs: number;
	readonly anticipationMs: number;
	readonly strokeMs: number;
	readonly holdMs: number;
	readonly releaseMs: number;
	readonly cooldownMs: number;
	readonly params: Readonly<Record<string, number>>;
}

export interface GestureOptions {
	readonly seed?: number;
	readonly maxActive?: number;
	/** Auto-trigger from prosody. Defaults to true. */
	readonly autoTrigger?: boolean;
	/** Minimum spacing between automatic gestures, in milliseconds. */
	readonly autoGapMs?: number;
}

export interface GestureContext {
	readonly speaking?: boolean;
	readonly emphasis?: number;
	readonly sentenceEnd?: boolean;
	readonly pause?: boolean;
	readonly emotion?: EmotionId;
	readonly energy?: number;
}

interface ActiveGesture {
	readonly atom: GestureAtom;
	readonly intensity: number;
	readonly params: Record<string, number>;
	elapsedMs: number;
}

function defineAtom(
	id: GestureId,
	anticipationMs: number,
	strokeMs: number,
	holdMs: number,
	releaseMs: number,
	cooldownMs: number,
	params: Readonly<Record<string, number>>,
): GestureAtom {
	return Object.freeze({
		id,
		durationMs: anticipationMs + strokeMs + holdMs + releaseMs,
		anticipationMs,
		strokeMs,
		holdMs,
		releaseMs,
		cooldownMs,
		params: Object.freeze({ ...params }),
	});
}

export const GESTURE_ATOMS: Readonly<Record<GestureId, GestureAtom>> = {
	nod: defineAtom("nod", 80, 120, 60, 160, 700, { depth: 1 }),
	head_tilt: defineAtom("head_tilt", 120, 220, 600, 220, 2000, { angle: 9, hold: 600 }),
	lean_in: defineAtom("lean_in", 180, 320, 700, 300, 4000, { amount: 0.55, chest: 0.3 }),
	lean_back: defineAtom("lean_back", 160, 300, 500, 320, 4500, { amount: 0.45 }),
	shrug: defineAtom("shrug", 140, 260, 380, 260, 2500, { raise: 0.65 }),
	wave: defineAtom("wave", 160, 520, 240, 300, 3000, {
		raise: 0.8,
		bend: 1,
		swing: 0.5,
		cycles: 2,
	}),
	point: defineAtom("point", 150, 300, 700, 260, 3500, { reach: 1, side: 1 }),
	think_pose: defineAtom("think_pose", 220, 380, 1500, 320, 6000, {
		raise: 1,
		bend: 1,
		angle: 7,
	}),
	hand_to_chest: defineAtom("hand_to_chest", 180, 320, 900, 300, 5000, { raise: 1 }),
	brow_flash: defineAtom("brow_flash", 60, 100, 40, 140, 900, { raise: 0.85 }),
};

export function isGestureId(value: unknown): value is GestureId {
	return typeof value === "string" && (GESTURE_IDS as readonly string[]).includes(value);
}

export function gesturePhaseAt(atom: GestureAtom, elapsedMs: number): GesturePhase {
	const elapsed = Math.max(0, finiteOr(elapsedMs, 0));
	if (elapsed < atom.anticipationMs) return "anticipation";
	if (elapsed < atom.anticipationMs + atom.strokeMs) return "stroke";
	if (elapsed < atom.anticipationMs + atom.strokeMs + atom.holdMs) return "hold";
	return "release";
}

/** Authored weight envelope, `0..1`. Phases meet without discontinuities. */
export function gestureWeightAt(atom: GestureAtom, elapsedMs: number): number {
	const elapsed = Math.max(0, finiteOr(elapsedMs, 0));
	if (elapsed >= atom.durationMs) return 0;
	if (elapsed < atom.anticipationMs) {
		const p = atom.anticipationMs > 0 ? elapsed / atom.anticipationMs : 1;
		return 0.32 * easeInOutSine(p);
	}
	const strokeEnd = atom.anticipationMs + atom.strokeMs;
	if (elapsed < strokeEnd) {
		const p = atom.strokeMs > 0 ? (elapsed - atom.anticipationMs) / atom.strokeMs : 1;
		return 0.32 + 0.68 * easeOutCubic(p);
	}
	const holdEnd = strokeEnd + atom.holdMs;
	if (elapsed < holdEnd) {
		const p = atom.holdMs > 0 ? (elapsed - strokeEnd) / atom.holdMs : 1;
		return 1 - 0.08 * p;
	}
	const release = Math.max(1, atom.releaseMs);
	const p = clamp01((elapsed - holdEnd) / release);
	return 0.92 * (1 - easeInOutSine(p));
}

const SENTENCE_CANDIDATES: Readonly<Record<EmotionId, readonly GestureId[]>> = {
	neutral: ["nod", "head_tilt", "brow_flash"],
	happy: ["nod", "brow_flash", "head_tilt"],
	sad: ["nod", "head_tilt"],
	angry: ["nod", "brow_flash"],
	surprised: ["brow_flash", "shrug", "nod"],
	relaxed: ["nod", "head_tilt"],
	thinking: ["think_pose", "head_tilt", "nod"],
	shy: ["hand_to_chest", "head_tilt", "nod"],
	excited: ["nod", "brow_flash", "head_tilt"],
};

const EMPHASIS_CANDIDATES: readonly GestureId[] = ["brow_flash", "nod"];
const PAUSE_CANDIDATES: readonly GestureId[] = ["head_tilt", "lean_in"];

export class GestureController {
	private readonly rng: SeededRandom;
	private readonly maxActive: number;
	private readonly autoEnabled: boolean;
	private readonly autoGapMs: number;
	private readonly readyAt: Record<GestureId, number>;
	private readonly active: ActiveGesture[] = [];

	private clockMs = 0;
	private lastAutoAt = Number.NEGATIVE_INFINITY;
	private previousEmphasis = 0;
	private previousPause = false;
	private previousSentenceEnd = false;

	constructor(options: GestureOptions = {}) {
		this.rng = createSeededRandom(Number.isFinite(options.seed) ? (options.seed as number) : 0x9e51);
		this.maxActive = clamp(
			Number.isFinite(options.maxActive) ? Math.floor(options.maxActive as number) : 3,
			1,
			8,
		);
		this.autoEnabled = options.autoTrigger !== false;
		this.autoGapMs = clamp(
			Number.isFinite(options.autoGapMs) ? (options.autoGapMs as number) : 1100,
			0,
			60_000,
		);
		this.readyAt = {} as Record<GestureId, number>;
		for (const id of GESTURE_IDS) this.readyAt[id] = 0;
	}

	get activeCount(): number {
		return this.active.length;
	}

	get activeIds(): readonly GestureId[] {
		return this.active.map((gesture) => gesture.atom.id);
	}

	get clock(): number {
		return this.clockMs;
	}

	isCoolingDown(id: GestureId): boolean {
		return this.clockMs < (this.readyAt[id] ?? 0);
	}

	cooldownRemainingMs(id: GestureId): number {
		return Math.max(0, (this.readyAt[id] ?? 0) - this.clockMs);
	}

	/** Explicit intent. Returns false when the id is unknown or on cooldown. */
	requestGesture(request: GestureRequest): boolean {
		if (typeof request !== "object" || request === null) return false;
		const source = request as unknown as Record<string, unknown>;
		const id = source.id;
		if (!isGestureId(id)) return false;

		const intensity = clamp01(finiteOr(typeof source.intensity === "number" ? source.intensity : 1, 1));
		const params: Record<string, number> = {};
		const rawParams = source.params;
		if (typeof rawParams === "object" && rawParams !== null && !Array.isArray(rawParams)) {
			let count = 0;
			for (const [key, value] of Object.entries(rawParams)) {
				if (count >= 24) break;
				if (typeof value !== "number" || !Number.isFinite(value)) continue;
				if (key === "__proto__" || key === "prototype" || key === "constructor") continue;
				if (key.length === 0 || key.length > 32) continue;
				params[key] = clamp(value, -4, 4);
				count += 1;
			}
		}
		return this.spawn(id, intensity, params);
	}

	advance(deltaMs: number, context: GestureContext = {}): void {
		context = context ?? {};
		const step = clamp(finiteOr(deltaMs, 0), 0, 1000);
		if (step <= 0) return;
		this.clockMs += step;

		for (let i = this.active.length - 1; i >= 0; i -= 1) {
			const gesture = this.active[i] as ActiveGesture;
			gesture.elapsedMs += step;
			if (gesture.elapsedMs >= gesture.atom.durationMs) this.active.splice(i, 1);
		}

		const pressure = clamp01(finiteOr(context.emphasis ?? 0, 0));
		const sentenceEnd = context.sentenceEnd === true;
		const pause = context.pause === true;
		const speaking = context.speaking === true;

		if (this.autoEnabled && this.clockMs - this.lastAutoAt >= this.autoGapMs) {
			if (sentenceEnd && !this.previousSentenceEnd) {
				this.autoTrigger("sentence", pressure, context);
			} else if (pressure >= 0.68 && this.previousEmphasis < 0.68) {
				this.autoTrigger("emphasis", pressure, context);
			} else if (pause && !this.previousPause && speaking) {
				this.autoTrigger("pause", pressure, context);
			}
		}

		this.previousEmphasis = pressure;
		this.previousPause = pause;
		this.previousSentenceEnd = sentenceEnd;
	}

	update(deltaMs: number, context: GestureContext = {}): GestureFrame | null {
		this.advance(deltaMs, context);
		return this.snapshot();
	}

	snapshot(): GestureFrame | null {
		let best: ActiveGesture | null = null;
		let bestWeight = -1;
		for (const gesture of this.active) {
			const weight = gestureWeightAt(gesture.atom, gesture.elapsedMs) * gesture.intensity;
			if (weight > bestWeight) {
				bestWeight = weight;
				best = gesture;
			}
		}
		if (!best) return null;

		return {
			id: best.atom.id,
			phase: gesturePhaseAt(best.atom, best.elapsedMs),
			progress: clamp01(best.elapsedMs / best.atom.durationMs),
			weight: clamp01(bestWeight),
			params: { ...best.atom.params, ...best.params },
		};
	}

	reset(): void {
		this.active.length = 0;
		this.clockMs = 0;
		this.lastAutoAt = Number.NEGATIVE_INFINITY;
		this.previousEmphasis = 0;
		this.previousPause = false;
		this.previousSentenceEnd = false;
		for (const id of GESTURE_IDS) this.readyAt[id] = 0;
	}

	private spawn(id: GestureId, intensity: number, params: Record<string, number>): boolean {
		if (this.active.length >= this.maxActive) return false;
		if (this.clockMs < this.readyAt[id]) return false;
		const atom = GESTURE_ATOMS[id];
		this.readyAt[id] = this.clockMs + atom.cooldownMs;
		this.active.push({ atom, intensity, params, elapsedMs: 0 });
		return true;
	}

	private autoTrigger(trigger: GestureTrigger, pressure: number, context: GestureContext): void {
		const emotion = context.emotion ?? "neutral";
		const candidates =
			trigger === "sentence"
				? Object.prototype.hasOwnProperty.call(SENTENCE_CANDIDATES, emotion)
					? SENTENCE_CANDIDATES[emotion]
					: SENTENCE_CANDIDATES.neutral
				: trigger === "emphasis"
					? EMPHASIS_CANDIDATES
					: PAUSE_CANDIDATES;
		if (candidates.length === 0) return;

		const intensity = clamp(
			(trigger === "sentence" ? 0.6 : trigger === "emphasis" ? 0.55 : 0.5) +
				pressure * 0.35 +
				(context.emotion === "excited" ? 0.08 : 0),
			0.35,
			1,
		);
		const start = this.rng.int(0, candidates.length - 1);
		for (let offset = 0; offset < candidates.length; offset += 1) {
			const id = candidates[(start + offset) % candidates.length] as GestureId;
			if (this.spawn(id, intensity, {})) {
				this.lastAutoAt = this.clockMs;
				return;
			}
		}
	}
}
