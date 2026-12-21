/**
 * Hazard-based blink controller.
 *
 * Blinks are event-scheduled rather than sampled every tick: the controller
 * draws an exponential inter-arrival time from a seeded RNG, then evaluates the
 * eyelid envelope analytically. That makes the output independent of tick
 * granularity and keeps every value replayable from the seed plus the elapsed
 * clock.
 */

import { EMOTIONS, type EmotionId } from "./types.ts";
import { clamp, clamp01, createSeededRandom, smoothstep, type SeededRandom } from "./math.ts";

export interface BlinkOptions {
	/** Deterministic seed for inter-arrival, double-blink, and jitter draws. */
	readonly seed?: number;
	/** Baseline blinks per second while neutral. */
	readonly baseRatePerSecond?: number;
	readonly refractoryMs?: number;
	readonly doubleBlinkChance?: number;
	readonly closeMs?: number;
	readonly holdMs?: number;
	readonly openMs?: number;
	/** Lower bound for an open-eye interval, in milliseconds. */
	readonly minOpenMs?: number;
}

export interface BlinkModulation {
	/** Continuous arousal in `-1..1`; high arousal blinks more often. */
	readonly arousal?: number;
	/** Optional explicit emotion id, used for a small rate bias. */
	readonly emotion?: EmotionId;
	readonly speaking?: boolean;
	/** Host energy in `0..1`; adds a small rate bias. */
	readonly energy?: number;
}

const DEFAULT_BASE_RATE = 0.24; // ~14.4 blinks per minute
const DEFAULT_REFRACTORY_MS = 140;
const DEFAULT_DOUBLE_CHANCE = 0.12;
const DEFAULT_CLOSE_MS = 65;
const DEFAULT_HOLD_MS = 45;
const DEFAULT_OPEN_MS = 130;
const DEFAULT_MIN_OPEN_MS = 700;
const MAX_STEP_MS = 1000;

const EMOTION_RATE: Readonly<Record<EmotionId, number>> = {
	neutral: 1,
	happy: 1.02,
	sad: 0.82,
	angry: 1.22,
	surprised: 1.85,
	relaxed: 0.62,
	thinking: 0.78,
	shy: 1.25,
	excited: 1.4,
};

/** Closure envelope for one blink, `0` open and `1` fully closed. */
export function blinkClosure(
	elapsedMs: number,
	closeMs = DEFAULT_CLOSE_MS,
	holdMs = DEFAULT_HOLD_MS,
	openMs = DEFAULT_OPEN_MS,
): number {
	const elapsed = Number.isFinite(elapsedMs) ? elapsedMs : 0;
	const close = Math.max(1, Number.isFinite(closeMs) ? closeMs : DEFAULT_CLOSE_MS);
	const hold = Math.max(0, Number.isFinite(holdMs) ? holdMs : DEFAULT_HOLD_MS);
	const open = Math.max(1, Number.isFinite(openMs) ? openMs : DEFAULT_OPEN_MS);
	if (elapsed <= 0) return 0;
	if (elapsed < close) return smoothstep(0, close, elapsed);
	if (elapsed < close + hold) return 1;
	if (elapsed < close + hold + open) {
		return 1 - smoothstep(close + hold, close + hold + open, elapsed);
	}
	return 0;
}

function isEmotionId(value: unknown): value is EmotionId {
	return typeof value === "string" && (EMOTIONS as readonly string[]).includes(value);
}

export class BlinkController {
	private rng: SeededRandom;
	private readonly initialSeed: number;
	private readonly baseRatePerSecond: number;
	private readonly refractoryMs: number;
	private readonly doubleBlinkChance: number;
	private readonly closeMs: number;
	private readonly holdMs: number;
	private readonly openMs: number;
	private readonly minOpenMs: number;

	private clockMsValue = 0;
	private nextBlinkMs = 0;
	private firstStartMs = -1;
	private secondStartMs = -1;
	private closures = 0;
	private opennessValue = 1;
	private rateHzValue = DEFAULT_BASE_RATE;

	constructor(options: BlinkOptions = {}) {
		this.initialSeed = Number.isFinite(options.seed) ? (options.seed as number) : 0x51ee9;
		this.rng = createSeededRandom(this.initialSeed);
		this.baseRatePerSecond = clamp(
			Number.isFinite(options.baseRatePerSecond) ? (options.baseRatePerSecond as number) : DEFAULT_BASE_RATE,
			0,
			4,
		);
		this.refractoryMs = clamp(
			Number.isFinite(options.refractoryMs) ? (options.refractoryMs as number) : DEFAULT_REFRACTORY_MS,
			0,
			5000,
		);
		this.doubleBlinkChance = clamp01(
			Number.isFinite(options.doubleBlinkChance) ? (options.doubleBlinkChance as number) : DEFAULT_DOUBLE_CHANCE,
		);
		this.closeMs = clamp(
			Number.isFinite(options.closeMs) ? (options.closeMs as number) : DEFAULT_CLOSE_MS,
			10,
			400,
		);
		this.holdMs = clamp(
			Number.isFinite(options.holdMs) ? (options.holdMs as number) : DEFAULT_HOLD_MS,
			0,
			400,
		);
		this.openMs = clamp(
			Number.isFinite(options.openMs) ? (options.openMs as number) : DEFAULT_OPEN_MS,
			10,
			600,
		);
		this.minOpenMs = clamp(
			Number.isFinite(options.minOpenMs) ? (options.minOpenMs as number) : DEFAULT_MIN_OPEN_MS,
			0,
			10_000,
		);
		this.rateHzValue = this.baseRatePerSecond;
		this.nextBlinkMs = this.sampleInterval(this.baseRatePerSecond);
	}

	/** Eyelid openness, `0` closed and `1` open. */
	get openness(): number {
		return this.opennessValue;
	}

	get blinking(): boolean {
		return this.firstStartMs >= 0 && this.clockMsValue < this.chainEndMs();
	}

	/** Number of closures scheduled (a double blink counts twice). */
	get blinkCount(): number {
		return this.closures;
	}

	get clockMs(): number {
		return this.clockMsValue;
	}

	get currentRateHz(): number {
		return this.rateHzValue;
	}

	get nextBlinkInMs(): number {
		if (this.firstStartMs >= 0) return 0;
		return Math.max(0, this.nextBlinkMs - this.clockMsValue);
	}

	/**
	 * Advance by `deltaMs` and return eyelid openness. The envelope is computed
	 * at the new clock, so missing or extra intermediate calls do not change the
	 * current shape.
	 */
	update(deltaMs: number, modulation: BlinkModulation = {}): number {
		modulation = modulation ?? {};
		const step = clamp(Number.isFinite(deltaMs) ? deltaMs : 0, 0, MAX_STEP_MS);
		this.clockMsValue += step;

		const rate = this.rateFor(modulation);
		this.rateHzValue = rate;

		if (this.firstStartMs < 0 && this.clockMsValue >= this.nextBlinkMs) {
			this.startBlink(this.nextBlinkMs);
		}

		if (this.firstStartMs >= 0 && this.clockMsValue >= this.chainEndMs()) {
			this.firstStartMs = -1;
			this.secondStartMs = -1;
			this.nextBlinkMs = this.clockMsValue + this.refractoryMs + this.sampleInterval(rate);
		}

		this.opennessValue = this.opennessAt(this.clockMsValue);
		return this.opennessValue;
	}

	reset(seed = this.initialSeed): void {
		this.rng = createSeededRandom(seed);
		this.clockMsValue = 0;
		this.firstStartMs = -1;
		this.secondStartMs = -1;
		this.closures = 0;
		this.opennessValue = 1;
		this.rateHzValue = this.baseRatePerSecond;
		this.nextBlinkMs = this.sampleInterval(this.baseRatePerSecond);
	}

	private get blinkDurationMs(): number {
		return this.closeMs + this.holdMs + this.openMs;
	}

	private rateFor(modulation: BlinkModulation): number {
		if (this.baseRatePerSecond <= 0) return 0;

		let scale = 1;
		if (isEmotionId(modulation.emotion)) scale *= EMOTION_RATE[modulation.emotion];

		const arousal = clamp(Number.isFinite(modulation.arousal) ? (modulation.arousal as number) : 0, -1, 1);
		scale *= 1 + arousal * 0.45;

		if (modulation.speaking === true) scale *= 1.18;

		const energy = clamp01(Number.isFinite(modulation.energy) ? (modulation.energy as number) : 0.5);
		scale *= 0.9 + energy * 0.2;

		return clamp(this.baseRatePerSecond * scale, 0, 4);
	}

	private sampleInterval(rate: number): number {
		if (!(rate > 1e-6)) return Number.POSITIVE_INFINITY;
		const draw = Math.min(1 - 1e-9, Math.max(1e-9, this.rng.next()));
		const seconds = -Math.log(1 - draw) / rate;
		return Math.max(this.minOpenMs, seconds * 1000);
	}

	private startBlink(atMs: number): void {
		this.firstStartMs = atMs;
		this.secondStartMs = -1;
		this.closures += 1;

		if (this.doubleBlinkChance > 0 && this.rng.next() < this.doubleBlinkChance) {
			const gap = 70 + this.rng.next() * 90;
			this.secondStartMs = atMs + this.blinkDurationMs + gap;
			this.closures += 1;
		}
	}

	private chainEndMs(): number {
		if (this.firstStartMs < 0) return Number.POSITIVE_INFINITY;
		const lastStart = this.secondStartMs >= 0 ? this.secondStartMs : this.firstStartMs;
		return lastStart + this.blinkDurationMs;
	}

	private opennessAt(timeMs: number): number {
		if (this.firstStartMs < 0) return 1;

		let closure = blinkClosure(timeMs - this.firstStartMs, this.closeMs, this.holdMs, this.openMs);
		if (this.secondStartMs >= 0) {
			closure = Math.max(closure, blinkClosure(timeMs - this.secondStartMs, this.closeMs, this.holdMs, this.openMs));
		}
		return clamp01(1 - closure);
	}
}
