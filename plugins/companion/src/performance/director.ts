/**
 * Performance director: the single tick entry point for the companion rig.
 *
 * The director composes expression, gaze, blink, idle, speech, and gestures on
 * one clock. `tick()` partitions a delta into at most 10 ms substeps so large
 * frames stay stable, and every subsystem is deterministic from the seed plus
 * the tick sequence.
 */

import {
	DEFAULT_EMOTION,
	clamp,
	type EmotionState,
	type GazeTarget,
	type GestureRequest,
	type PerformanceDirectorLike,
	type PerformanceDirectorOptions,
	type PerformanceFrame,
	type PerformanceState,
	type SpeechTimeline,
} from "./types.ts";
import { clamp01, deriveSeed, finiteOr } from "./math.ts";
import { BlinkController } from "./blink.ts";
import { isGazeTarget, GazeController } from "./gaze.ts";
import { IdleController } from "./idle.ts";
import { ExpressionController } from "./expression.ts";
import { SpeechPlayer } from "./speech.ts";
import { GestureController } from "./gesture.ts";

export const MAX_TICK_MS = 100;
export const MAX_SUBSTEP_MS = 10;

const EMOTION_KEYS = ["valence", "arousal", "affinity", "dominance"] as const;

interface MutableEmotionState {
	valence: number;
	arousal: number;
	affinity: number;
	dominance: number;
}

export class PerformanceDirector implements PerformanceDirectorLike {
	private readonly now: () => number;
	private readonly emotion: MutableEmotionState;
	private readonly blink: BlinkController;
	private readonly expression: ExpressionController;
	private readonly gaze: GazeController;
	private readonly idle: IdleController;
	private readonly speech: SpeechPlayer;
	private readonly gesture: GestureController;

	private lastNow = 0;
	private timeMsValue = 0;
	private speakingValue = false;
	private lastFrame: PerformanceFrame;

	constructor(options: PerformanceDirectorOptions = {}) {
		const raw = (options ?? {}) as PerformanceDirectorOptions;
		const seed = Number.isFinite(raw.seed) ? ((raw.seed as number) >>> 0) : 0x5eedf00d;

		this.now = typeof raw.now === "function" ? raw.now : Date.now;
		this.emotion = { ...DEFAULT_EMOTION };
		this.applyEmotionPatch(raw.emotion);

		this.blink = new BlinkController({ seed: deriveSeed(seed, 0xb1a1) });
		this.expression = new ExpressionController({ seed: deriveSeed(seed, 0xe3e3) });
		this.gaze = new GazeController({
			seed: deriveSeed(seed, 0x6a2e),
			initialTarget: isGazeTarget(raw.gaze) ? raw.gaze : "user",
		});
		this.idle = new IdleController({ seed: deriveSeed(seed, 0x1d1e) });
		this.speech = new SpeechPlayer();
		this.gesture = new GestureController({ seed: deriveSeed(seed, 0x9e51) });

		this.lastNow = this.safeNow();
		this.lastFrame = this.buildFrame(0);
	}

	get timeMs(): number {
		return this.timeMsValue;
	}

	get frame(): PerformanceFrame {
		return this.lastFrame;
	}

	get gazeTarget(): GazeTarget {
		return this.gaze.target;
	}

	speak(timeline: SpeechTimeline): void {
		this.speech.speak(timeline);
		this.speakingValue = this.speech.active;
		this.lastFrame = this.buildFrame(0);
	}

	stopSpeaking(): void {
		this.speech.stop();
		this.speakingValue = false;
		this.lastFrame = this.buildFrame(0);
	}

	setEmotion(patch: Partial<EmotionState>): void {
		this.applyEmotionPatch(patch);
	}

	setGaze(target: GazeTarget): void {
		if (isGazeTarget(target) && this.gaze.setTarget(target)) {
			this.lastFrame = this.buildFrame(0);
		}
	}

	requestGesture(request: GestureRequest): boolean {
		if (typeof request !== "object" || request === null) return false;
		const accepted = this.gesture.requestGesture(request);
		if (accepted) this.lastFrame = this.buildFrame(0);
		return accepted;
	}

	tick(deltaMs?: number): PerformanceFrame {
		const nowValue = this.safeNow();
		const delta =
			typeof deltaMs === "number"
				? finiteOr(deltaMs, 0)
				: finiteOr(nowValue - this.lastNow, 0);
		this.lastNow = nowValue;

		const dt = clamp(delta, 0, MAX_TICK_MS);
		this.timeMsValue += dt;

		if (dt > 0) {
			const steps = Math.max(1, Math.ceil(dt / MAX_SUBSTEP_MS));
			const step = dt / steps;
			for (let i = 0; i < steps; i += 1) this.step(step);
		}

		this.lastFrame = this.buildFrame(dt);
		return this.lastFrame;
	}

	snapshot(): PerformanceState {
		return {
			speaking: this.speakingValue,
			emotion: { ...this.emotion },
			gaze: this.gaze.target,
			frame: this.lastFrame,
		};
	}

	private step(stepMs: number): void {
		this.speech.advance(stepMs);
		const speaking = this.speech.active;
		this.speakingValue = speaking;
		const energy = clamp01(0.5 + this.emotion.arousal * 0.5);

		this.blink.update(stepMs, {
			emotion: this.expression.target,
			arousal: this.emotion.arousal,
			energy,
			speaking,
		});
		this.expression.advance(stepMs, this.emotion, {
			gaze: this.gaze.target,
			speaking,
			energy,
		});
		this.gaze.advance(stepMs, this.blink.openness, {
			speaking,
			emotion: this.expression.target,
			energy,
		});
		this.idle.advance(stepMs, {
			arousal: this.emotion.arousal,
			energy,
			speaking,
			emotion: this.expression.target,
			valence: this.emotion.valence,
			affinity: this.emotion.affinity,
		});
		this.gesture.advance(stepMs, {
			speaking,
			emphasis: this.speech.currentEmphasis,
			sentenceEnd: this.speech.currentSentenceEnd,
			pause: this.speech.currentPause,
			emotion: this.expression.target,
			energy,
		});
	}

	private buildFrame(deltaMs: number): PerformanceFrame {
		return {
			timeMs: this.timeMsValue,
			deltaMs,
			expression: this.expression.snapshot(),
			gaze: this.gaze.snapshot(),
			body: this.idle.snapshot(),
			mouth: this.speech.sample(),
			gesture: this.gesture.snapshot(),
		};
	}

	private applyEmotionPatch(patch: Partial<EmotionState> | undefined): void {
		if (!patch || typeof patch !== "object") return;
		const source = patch as Record<string, unknown>;
		for (const key of EMOTION_KEYS) {
			const value = source[key];
			if (typeof value === "number" && Number.isFinite(value)) {
				this.emotion[key] = clamp(value, -1, 1);
			}
		}
	}

	private safeNow(): number {
		try {
			const value = this.now();
			return Number.isFinite(value) ? value : this.lastNow;
		} catch {
			return this.lastNow;
		}
	}
}

export function createPerformanceDirector(options: PerformanceDirectorOptions = {}): PerformanceDirector {
	return new PerformanceDirector(options);
}
