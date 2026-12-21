/**
 * Semantic gaze state machine.
 *
 * A gaze target is a named intent (`user`, `screen`, `thought`, ...), never a
 * uniformly random point. The controller maps the intent to an authored anchor,
 * then layers seeded micro-saccades and slow drift on top. Eyes move in a short
 * ballistic saccade, hold the fixation, and settle into rest; requesting `none`
 * runs an explicit return phase to neutral.
 */

import { GAZE_TARGETS, type EmotionId, type GazeFrame, type GazeTarget } from "./types.ts";
import {
	clamp,
	clamp01,
	createSeededRandom,
	damp,
	finiteOr,
	lowFrequencyNoise,
	type SeededRandom,
} from "./math.ts";

export type GazeMotionPhase = "saccade" | "hold" | "return" | "rest";

export interface GazeAnchor {
	/** Normalized eye offset, `-1` left to `1` right. */
	readonly eyeX: number;
	readonly eyeY: number;
	/** Desired total head rotation in degrees. */
	readonly headYaw: number;
	readonly headPitch: number;
	readonly headRoll: number;
}

export interface GazeOptions {
	readonly seed?: number;
	readonly initialTarget?: GazeTarget;
	/** Eye approach time constant in milliseconds. */
	readonly eyeTauMs?: number;
	/** Head approach time constant in milliseconds. */
	readonly headTauMs?: number;
	/** Neck approach time constant in milliseconds. */
	readonly neckTauMs?: number;
}

export interface GazeModulation {
	readonly speaking?: boolean;
	readonly emotion?: EmotionId;
	/** Host energy in `0..1`. */
	readonly energy?: number;
}

export const GAZE_ANCHORS: Readonly<Record<GazeTarget, GazeAnchor>> = {
	camera: Object.freeze({ eyeX: 0, eyeY: 0.04, headYaw: 0, headPitch: 1, headRoll: 0 }),
	user: Object.freeze({ eyeX: 0, eyeY: 0, headYaw: 0, headPitch: 0, headRoll: 0 }),
	speaker: Object.freeze({ eyeX: 0.02, eyeY: 0.02, headYaw: 0.5, headPitch: 0.4, headRoll: -0.6 }),
	thought: Object.freeze({ eyeX: -0.42, eyeY: 0.42, headYaw: -5, headPitch: 7, headRoll: -5 }),
	screen: Object.freeze({ eyeX: 0.28, eyeY: -0.32, headYaw: 4, headPitch: -7, headRoll: 2 }),
	left: Object.freeze({ eyeX: -0.7, eyeY: 0.02, headYaw: -16, headPitch: 0, headRoll: 3 }),
	right: Object.freeze({ eyeX: 0.7, eyeY: 0.02, headYaw: 16, headPitch: 0, headRoll: -3 }),
	none: Object.freeze({ eyeX: 0, eyeY: 0, headYaw: 0, headPitch: 0, headRoll: 0 }),
};

const HOLD_RANGES: Readonly<Record<GazeTarget, readonly [number, number]>> = {
	camera: [2200, 4200],
	user: [2600, 5200],
	speaker: [1800, 3600],
	thought: [1400, 2800],
	screen: [1800, 3400],
	left: [900, 1600],
	right: [900, 1600],
	none: [0, 0],
};

export function isGazeTarget(value: unknown): value is GazeTarget {
	return typeof value === "string" && (GAZE_TARGETS as readonly string[]).includes(value);
}

export class GazeController {
	private readonly rng: SeededRandom;
	private readonly seed: number;
	private readonly eyeTauMs: number;
	private readonly headTauMs: number;
	private readonly neckTauMs: number;

	private clockMsValue = 0;
	private targetValue: GazeTarget;
	private phaseValue: GazeMotionPhase = "rest";
	private phaseElapsedMs = 0;
	private saccadeDurationMs = 110;
	private holdDurationValue = 2600;
	private returnDurationMs = 260;
	private nextMicroMs = 0;

	private eyeXValue = 0;
	private eyeYValue = 0;
	private headYawValue = 0;
	private headPitchValue = 0;
	private headRollValue = 0;
	private neckYawValue = 0;
	private neckPitchValue = 0;
	private microX = 0;
	private microY = 0;
	private blinkValue = 1;

	constructor(options: GazeOptions = {}) {
		this.seed = Number.isFinite(options.seed) ? (options.seed as number) >>> 0 : 0x6a2e;
		this.rng = createSeededRandom(this.seed);
		this.eyeTauMs = clamp(Number.isFinite(options.eyeTauMs) ? (options.eyeTauMs as number) : 45, 4, 500);
		this.headTauMs = clamp(Number.isFinite(options.headTauMs) ? (options.headTauMs as number) : 155, 20, 1000);
		this.neckTauMs = clamp(Number.isFinite(options.neckTauMs) ? (options.neckTauMs as number) : 190, 20, 1200);
		this.targetValue = isGazeTarget(options.initialTarget) ? options.initialTarget : "user";
		this.nextMicroMs = this.clockMsValue + 900 + this.rng.next() * 1200;
	}

	get target(): GazeTarget {
		return this.targetValue;
	}

	get phase(): GazeMotionPhase {
		return this.phaseValue;
	}

	get clockMs(): number {
		return this.clockMsValue;
	}

	get holdDurationMs(): number {
		return this.holdDurationValue;
	}

	/** Change the semantic gaze intent. Unknown values are ignored. */
	setTarget(target: GazeTarget): boolean {
		if (!isGazeTarget(target)) return false;
		if (target === this.targetValue) return true;

		this.targetValue = target;
		this.phaseValue = target === "none" ? "return" : "saccade";
		this.phaseElapsedMs = 0;
		this.saccadeDurationMs = 80 + this.rng.next() * 70;
		this.returnDurationMs = 220 + this.rng.next() * 140;
		const range = HOLD_RANGES[target];
		this.holdDurationValue = range[0] + this.rng.next() * (range[1] - range[0]);
		return true;
	}

	advance(deltaMs: number, blink = 1, modulation: GazeModulation = {}): void {
		modulation = modulation ?? {};
		const step = clamp(Number.isFinite(deltaMs) ? deltaMs : 0, 0, 1000);
		this.clockMsValue += step;
		this.blinkValue = clamp01(finiteOr(blink, 1));
		this.phaseElapsedMs += step;

		if (this.phaseValue === "saccade" && this.phaseElapsedMs >= this.saccadeDurationMs) {
			this.phaseValue = "hold";
			this.phaseElapsedMs = 0;
		} else if (this.phaseValue === "hold" && this.phaseElapsedMs >= this.holdDurationValue) {
			this.phaseValue = "rest";
			this.phaseElapsedMs = 0;
		} else if (this.phaseValue === "return" && this.phaseElapsedMs >= this.returnDurationMs) {
			this.phaseValue = "rest";
			this.phaseElapsedMs = 0;
		}

		this.stepMicro(step);
		this.stepPose(step, modulation);
	}

	update(deltaMs: number, blink = 1, modulation: GazeModulation = {}): GazeFrame {
		this.advance(deltaMs, blink, modulation);
		return this.snapshot();
	}

	snapshot(): GazeFrame {
		return {
			target: this.targetValue,
			eyeX: clamp(this.eyeXValue, -1, 1),
			eyeY: clamp(this.eyeYValue, -1, 1),
			headYaw: clamp(this.headYawValue, -35, 35),
			headPitch: clamp(this.headPitchValue, -25, 25),
			headRoll: clamp(this.headRollValue, -18, 18),
			neckYaw: clamp(this.neckYawValue, -20, 20),
			neckPitch: clamp(this.neckPitchValue, -15, 15),
			blink: clamp01(this.blinkValue),
		};
	}

	private stepMicro(step: number): void {
		if (this.clockMsValue >= this.nextMicroMs) {
			const strength = this.phaseValue === "rest" ? 1 : 0.35;
			this.microX = clamp(this.microX + this.rng.range(-0.045, 0.045) * strength, -0.09, 0.09);
			this.microY = clamp(this.microY + this.rng.range(-0.028, 0.028) * strength, -0.06, 0.06);
			this.nextMicroMs = this.clockMsValue + this.rng.range(850, 1900);
		}
		this.microX = damp(this.microX, 0, 125, step);
		this.microY = damp(this.microY, 0, 145, step);
	}

	private stepPose(step: number, modulation: GazeModulation): void {
		const anchor = GAZE_ANCHORS[this.targetValue];
		const driftX = lowFrequencyNoise(this.clockMsValue, 2600, this.seed + 11) * 0.012;
		const driftY = lowFrequencyNoise(this.clockMsValue, 3100, this.seed + 23) * 0.01;
		const desiredEyeX = clamp(anchor.eyeX + this.microX + driftX, -1, 1);
		const desiredEyeY = clamp(anchor.eyeY + this.microY + driftY, -1, 1);

		const eyeTau = this.phaseValue === "saccade" ? Math.max(24, this.eyeTauMs * 0.7) : this.eyeTauMs * 2;
		this.eyeXValue = clamp(damp(this.eyeXValue, desiredEyeX, eyeTau, step), -1, 1);
		this.eyeYValue = clamp(damp(this.eyeYValue, desiredEyeY, eyeTau, step), -1, 1);

		const headBoost = modulation.speaking === true ? 0.9 : 1;
		const headTau = this.headTauMs * headBoost;
		const headYawTarget = clamp(anchor.headYaw + this.microX * 5 + driftX * 7, -35, 35);
		const headPitchTarget = clamp(anchor.headPitch + this.microY * 4 + driftY * 6, -25, 25);
		const headRollTarget = clamp(anchor.headRoll + driftX * 3, -18, 18);

		this.neckYawValue = clamp(
			damp(this.neckYawValue, headYawTarget * 0.36, this.neckTauMs, step),
			-20,
			20,
		);
		this.neckPitchValue = clamp(
			damp(this.neckPitchValue, headPitchTarget * 0.36, this.neckTauMs, step),
			-15,
			15,
		);
		this.headYawValue = clamp(damp(this.headYawValue, headYawTarget * 0.64, headTau, step), -30, 30);
		this.headPitchValue = clamp(damp(this.headPitchValue, headPitchTarget * 0.64, headTau, step), -23, 23);
		this.headRollValue = clamp(damp(this.headRollValue, headRollTarget, headTau, step), -18, 18);
	}
}
