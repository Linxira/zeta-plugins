/**
 * Layered idle motion: breathing, micro-sway, and weight shift.
 *
 * Idle motion is a sum of incommensurate low-frequency oscillators, not a list
 * of random timers. That keeps it continuous, non-repeating over practical
 * session lengths, and fully determined by the seed plus elapsed time.
 */

import type { BodyFrame, EmotionId } from "./types.ts";
import { clamp, clamp01, damp, finiteOr, lowFrequencyNoise, TAU, valueNoise1D } from "./math.ts";

export interface IdleOptions {
	readonly seed?: number;
	/** Resting breathing rate in breaths per minute; clamped to `12..18`. */
	readonly breathingBpm?: number;
	/** Global multiplier for sway and shoulder motion, `0..2`. */
	readonly motionScale?: number;
}

export interface IdleModulation {
	readonly arousal?: number;
	/** Host energy in `0..1`. */
	readonly energy?: number;
	readonly speaking?: boolean;
	readonly emotion?: EmotionId;
	readonly valence?: number;
	readonly affinity?: number;
}

export class IdleController {
	private readonly seed: number;
	private readonly baseBpm: number;
	private readonly motionScale: number;
	private readonly weightPeriodMs: number;
	private readonly weightPhaseOffset: number;

	private clockMs = 0;
	private breathPhaseValue: number;
	private bpmValue: number;
	private amplitudeValue = 1;
	private weightValue = 0;
	private leanValue = 0;

	constructor(options: IdleOptions = {}) {
		this.seed = Number.isFinite(options.seed) ? (options.seed as number) >>> 0 : 0x1d1e;
		this.baseBpm = clamp(
			Number.isFinite(options.breathingBpm) ? (options.breathingBpm as number) : 14.2,
			12,
			18,
		);
		this.motionScale = clamp(
			Number.isFinite(options.motionScale) ? (options.motionScale as number) : 1,
			0,
			2,
		);
		this.weightPeriodMs = 9200 + (this.seed % 4100);
		this.weightPhaseOffset = ((this.seed >>> 11) % 1000) / 1000;
		this.breathPhaseValue = ((this.seed >>> 7) % 1000) / 1000;
		this.bpmValue = this.baseBpm;
	}

	get bpm(): number {
		return this.bpmValue;
	}

	get breathPhase(): number {
		return this.breathPhaseValue;
	}

	get weightShift(): number {
		return this.weightValue;
	}

	get lean(): number {
		return this.leanValue;
	}

	advance(deltaMs: number, modulation: IdleModulation = {}): void {
		modulation = modulation ?? {};
		const step = clamp(finiteOr(deltaMs, 0), 0, 1000);
		if (step <= 0) return;
		this.clockMs += step;

		const arousal = clamp(finiteOr(modulation.arousal ?? 0, 0), -1, 1);
		const energy = clamp01(finiteOr(modulation.energy ?? 0.5, 0.5));
		const valence = clamp(finiteOr(modulation.valence ?? 0, 0), -1, 1);
		const affinity = clamp(finiteOr(modulation.affinity ?? 0, 0), -1, 1);
		const speaking = modulation.speaking === true;
		const emotion = modulation.emotion;

		let targetBpm =
			this.baseBpm + arousal * 2.4 + (speaking ? 1.2 : 0) + (energy - 0.5) * 1.4;
		if (emotion === "surprised") targetBpm += 1.5;
		else if (emotion === "relaxed") targetBpm -= 1.2;
		else if (emotion === "sad") targetBpm -= 0.6;
		targetBpm = clamp(targetBpm, 12, 18);

		this.bpmValue = damp(this.bpmValue, targetBpm, 800, step);
		this.breathPhaseValue += (this.bpmValue / 60) * (step / 1000);
		if (this.breathPhaseValue >= 1) this.breathPhaseValue %= 1;

		const amplitudeTarget =
			0.85 +
			energy * 0.15 +
			(emotion === "surprised" ? 0.1 : 0) -
			(speaking ? 0.1 : 0);
		this.amplitudeValue = damp(this.amplitudeValue, clamp(amplitudeTarget, 0.55, 1.2), 1200, step);

		const weightWave = Math.sin(
			TAU * (this.clockMs / this.weightPeriodMs + this.weightPhaseOffset),
		);
		this.weightValue = damp(this.weightValue, Math.tanh(weightWave * 1.9), 700, step);

		let leanTarget = valence * 0.1 + affinity * 0.16 + (energy - 0.5) * 0.1;
		if (emotion === "thinking") leanTarget -= 0.12;
		else if (emotion === "shy") leanTarget -= 0.08;
		else if (emotion === "sad") leanTarget -= 0.1;
		this.leanValue = damp(this.leanValue, clamp(leanTarget, -0.45, 0.45), 1400, step);
	}

	update(deltaMs: number, modulation: IdleModulation = {}): BodyFrame {
		this.advance(deltaMs, modulation);
		return this.snapshot();
	}

	snapshot(): BodyFrame {
		const breath = Math.sin(TAU * this.breathPhaseValue) * this.amplitudeValue;
		const noiseX = lowFrequencyNoise(this.clockMs, 5200, this.seed + 17);
		const noiseY = lowFrequencyNoise(this.clockMs, 7000, this.seed + 23);
		const shoulderNoise = valueNoise1D(this.clockMs / 4300, this.seed + 31);
		const chestNoise = valueNoise1D(this.clockMs / 6100, this.seed + 41);

		const swayX = clamp(
			(noiseX * 0.16 + this.weightValue * 0.3 + breath * 0.02) * this.motionScale,
			-1,
			1,
		);
		const swayY = clamp(
			(noiseY * 0.08 + breath * 0.14 + this.leanValue * 0.02) * this.motionScale,
			-1,
			1,
		);
		const shoulder = this.weightValue * 0.34 + shoulderNoise * 0.035;
		const chest = clamp(
			(breath * 0.42 + chestNoise * 0.04) * this.motionScale,
			-1,
			1,
		);

		return {
			breath: clamp(breath, -1, 1),
			swayX,
			swayY,
			lean: clamp(this.leanValue, -1, 1),
			shoulderL: clamp(-shoulder + breath * 0.06, -1, 1),
			shoulderR: clamp(shoulder + breath * 0.06, -1, 1),
			chest,
		};
	}
}
