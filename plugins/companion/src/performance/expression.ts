/**
 * Continuous affect to expression weights.
 *
 * Discrete emotion ids are only a display label. The underlying emotion state
 * is blended into all presets, then the internal weights are damped with
 * separate attack and release constants. Micro-expression targets follow the
 * same rule, so the face never snaps between presets.
 */

import {
	DEFAULT_EMOTION,
	EMOTIONS,
	type EmotionId,
	type EmotionState,
	type ExpressionFrame,
	type GazeTarget,
} from "./types.ts";
import { clamp, clamp01, damp, finiteOr, valueNoise1D } from "./math.ts";

export interface ExpressionOptions {
	readonly seed?: number;
	/** Time constant for a rising weight, in milliseconds. */
	readonly attackMs?: number;
	/** Time constant for a falling weight, in milliseconds. */
	readonly releaseMs?: number;
}

export interface ExpressionModulation {
	readonly gaze?: GazeTarget;
	readonly speaking?: boolean;
	/** Host energy in `0..1`; slightly widens the affect response. */
	readonly energy?: number;
}

interface MicroTarget {
	readonly brow: number;
	readonly cheek: number;
	readonly eyeSquint: number;
	readonly mouthAsymmetry: number;
}

interface MutableMicro {
	brow: number;
	cheek: number;
	eyeSquint: number;
	mouthAsymmetry: number;
}

const EMOTION_MICRO: Readonly<Record<EmotionId, MicroTarget>> = {
	neutral: { brow: 0, cheek: 0, eyeSquint: 0, mouthAsymmetry: 0 },
	happy: { brow: 0.12, cheek: 0.35, eyeSquint: 0.15, mouthAsymmetry: 0.12 },
	sad: { brow: -0.25, cheek: -0.1, eyeSquint: 0.05, mouthAsymmetry: -0.08 },
	angry: { brow: -0.4, cheek: 0.05, eyeSquint: 0.3, mouthAsymmetry: 0.1 },
	surprised: { brow: 0.65, cheek: 0.15, eyeSquint: -0.25, mouthAsymmetry: 0 },
	relaxed: { brow: 0.02, cheek: 0.12, eyeSquint: 0.12, mouthAsymmetry: 0.05 },
	thinking: { brow: -0.15, cheek: 0, eyeSquint: 0.08, mouthAsymmetry: -0.12 },
	shy: { brow: 0.08, cheek: 0.28, eyeSquint: 0.12, mouthAsymmetry: 0.18 },
	excited: { brow: 0.3, cheek: 0.32, eyeSquint: 0.1, mouthAsymmetry: 0.15 },
};

function zeroWeights(): Record<EmotionId, number> {
	const weights = {} as Record<EmotionId, number>;
	for (const id of EMOTIONS) weights[id] = 0;
	return weights;
}

export function isEmotionId(value: unknown): value is EmotionId {
	return typeof value === "string" && (EMOTIONS as readonly string[]).includes(value);
}

export class ExpressionController {
	private readonly seed: number;
	private readonly attackMs: number;
	private readonly releaseMs: number;
	private readonly weights: Record<EmotionId, number>;
	private readonly targetWeights: Record<EmotionId, number>;
	private readonly micro: MutableMicro = {
		brow: 0,
		cheek: 0,
		eyeSquint: 0,
		mouthAsymmetry: 0,
	};
	private readonly stateScratch = { valence: 0, arousal: 0, affinity: 0, dominance: 0 };

	private clockMsValue = 0;
	private targetValue: EmotionId = "neutral";
	private readonly switchMargin = 0.04;

	constructor(options: ExpressionOptions = {}) {
		this.seed = Number.isFinite(options.seed) ? (options.seed as number) >>> 0 : 0xe3e3;
		this.attackMs = clamp(Number.isFinite(options.attackMs) ? (options.attackMs as number) : 220, 10, 5000);
		this.releaseMs = clamp(
			Number.isFinite(options.releaseMs) ? (options.releaseMs as number) : 600,
			10,
			8000,
		);
		this.weights = zeroWeights();
		this.targetWeights = zeroWeights();
		this.weights.neutral = 1;
	}

	get target(): EmotionId {
		return this.targetValue;
	}

	get clockMs(): number {
		return this.clockMsValue;
	}

	getWeight(id: EmotionId): number {
		return this.weights[id] ?? 0;
	}

	advance(deltaMs: number, emotion: Partial<EmotionState> = DEFAULT_EMOTION, modulation: ExpressionModulation = {}): void {
		emotion = emotion ?? DEFAULT_EMOTION;
		modulation = modulation ?? {};
		const step = clamp(finiteOr(deltaMs, 0), 0, 1000);
		if (step <= 0) return;
		this.clockMsValue += step;

		const state = this.stateScratch;
		state.valence = clamp(finiteOr(emotion.valence ?? 0, 0), -1, 1);
		state.arousal = clamp(finiteOr(emotion.arousal ?? 0, 0), -1, 1);
		state.affinity = clamp(finiteOr(emotion.affinity ?? 0, 0), -1, 1);
		state.dominance = clamp(finiteOr(emotion.dominance ?? 0, 0), -1, 1);
		this.computeTargetWeights(state, modulation);
		this.blendWeights(step);
		this.updateDominant();
		this.blendMicro(state, modulation, step);
	}

	update(
		deltaMs: number,
		emotion: Partial<EmotionState> = DEFAULT_EMOTION,
		modulation: ExpressionModulation = {},
	): ExpressionFrame {
		this.advance(deltaMs, emotion, modulation);
		return this.snapshot();
	}

	snapshot(): ExpressionFrame {
		return {
			target: this.targetValue,
			intensity: clamp01(this.weights[this.targetValue]),
			weights: { ...this.weights },
			micro: { ...this.micro },
		};
	}

	private computeTargetWeights(state: EmotionState, modulation: ExpressionModulation): void {
		const influence = clamp01(finiteOr(modulation.energy ?? 0.5, 0.5));
		const valence = clamp(state.valence + (influence - 0.5) * 0.06, -1, 1);
		const arousal = clamp(state.arousal + (influence - 0.5) * 0.08, -1, 1);
		const affinity = state.affinity;
		const dominance = state.dominance;

		const positive = Math.max(0, valence);
		const negative = Math.max(0, -valence);
		const arousalUp = Math.max(0, arousal);
		const calm = Math.max(0, -arousal);
		const affinityUp = Math.max(0, affinity);
		const dominanceUp = Math.max(0, dominance);
		const absValence = Math.abs(valence);
		const absArousal = Math.abs(arousal);
		const gazeBonus = modulation.gaze === "thought" ? 0.18 : 0;

		const target = this.targetWeights;
		target.neutral = Math.max(
			0.02,
			0.32 +
				0.38 * (1 - absValence) * (1 - absArousal) +
				0.12 * (1 - affinityUp) -
				0.18 * Math.max(absValence, absArousal),
		);
		target.happy =
			positive * (0.85 + 0.25 * affinityUp) * (0.75 + 0.25 * positive) +
			0.1 * affinityUp * (1 - negative);
		target.sad = negative * (0.55 + 0.35 * calm) * (1 - 0.35 * dominanceUp);
		target.angry = negative * (0.45 + 0.55 * arousalUp) * (0.7 + 0.3 * dominanceUp);
		target.surprised = arousalUp * 0.95 * (1 - 0.45 * absValence);
		target.relaxed =
			positive * calm * 1.35 +
			Math.max(0, 0.2 - Math.abs(valence)) * Math.max(0, 0.2 - arousal) * 0.5;
		target.thinking = calm * 0.45 * (1 - absValence) + gazeBonus;
		target.shy =
			affinityUp * (0.85 + 0.3 * negative) * (1 - 0.45 * dominanceUp);
		target.excited = positive * arousalUp * 1.25 + positive * 0.15;

		for (const id of EMOTIONS) {
			target[id] = Math.max(0, finiteOr(target[id], 0));
		}
	}

	private blendWeights(step: number): void {
		let sum = 0;
		for (const id of EMOTIONS) {
			const goal = this.targetWeights[id];
			const current = this.weights[id];
			const tau = goal > current ? this.attackMs : this.releaseMs;
			const next = clamp(damp(current, goal, tau, step), 0, 1);
			this.weights[id] = next;
			sum += next;
		}

		if (sum <= 1e-6) {
			for (const id of EMOTIONS) this.weights[id] = 0;
			this.weights.neutral = 1;
			return;
		}
		for (const id of EMOTIONS) this.weights[id] /= sum;
	}

	private updateDominant(): void {
		let best: EmotionId = this.targetValue;
		let bestWeight = -1;
		for (const id of EMOTIONS) {
			const weight = this.weights[id];
			if (weight > bestWeight) {
				bestWeight = weight;
				best = id;
			}
		}

		if (best === this.targetValue) return;
		if (bestWeight > this.weights[this.targetValue] + this.switchMargin) {
			this.targetValue = best;
		}
	}

	private blendMicro(state: EmotionState, modulation: ExpressionModulation, step: number): void {
		let brow = 0;
		let cheek = 0;
		let eyeSquint = 0;
		let mouthAsymmetry = 0;
		for (const id of EMOTIONS) {
			const weight = this.weights[id];
			if (weight <= 0) continue;
			const micro = EMOTION_MICRO[id];
			brow += micro.brow * weight;
			cheek += micro.cheek * weight;
			eyeSquint += micro.eyeSquint * weight;
			mouthAsymmetry += micro.mouthAsymmetry * weight;
		}

		const noiseBrow = valueNoise1D(this.clockMsValue / 2600, this.seed + 5) * 0.03;
		const noiseCheek = valueNoise1D(this.clockMsValue / 3400, this.seed + 7) * 0.02;
		const noiseAsymmetry = valueNoise1D(this.clockMsValue / 2100, this.seed + 9) * 0.02;
		const speakingFlutter =
			modulation.speaking === true
				? valueNoise1D(this.clockMsValue / 380, this.seed + 13) * 0.025
				: 0;

		brow = clamp(brow + noiseBrow, -1, 1);
		cheek = clamp(cheek + noiseCheek, -1, 1);
		eyeSquint = clamp(eyeSquint + (state.arousal ?? 0) * 0.03, -1, 1);
		mouthAsymmetry = clamp(mouthAsymmetry + noiseAsymmetry + speakingFlutter, -1, 1);

		const attack = 110;
		const release = 280;
		this.micro.brow = damp(this.micro.brow, brow, Math.abs(brow) > Math.abs(this.micro.brow) ? attack : release, step);
		this.micro.cheek = damp(
			this.micro.cheek,
			cheek,
			Math.abs(cheek) > Math.abs(this.micro.cheek) ? attack : release,
			step,
		);
		this.micro.eyeSquint = damp(
			this.micro.eyeSquint,
			eyeSquint,
			Math.abs(eyeSquint) > Math.abs(this.micro.eyeSquint) ? attack : release,
			step,
		);
		this.micro.mouthAsymmetry = damp(
			this.micro.mouthAsymmetry,
			mouthAsymmetry,
			Math.abs(mouthAsymmetry) > Math.abs(this.micro.mouthAsymmetry) ? attack : release,
			step,
		);
	}
}
