/**
 * Deterministic math for the companion performance layer.
 *
 * Everything here is pure and driven by elapsed milliseconds. Animation code
 * never reads a wall clock: the same seed and the same tick sequence always
 * produce the same values. The helpers are deliberately small so the director
 * can run several hundred scalar updates per second without allocating.
 */

import { clamp, clamp01 } from "./types.ts";

export { clamp, clamp01 };

export const TAU = Math.PI * 2;

/** Return `value` when it is a finite number, otherwise `fallback`. */
export function finiteOr(value: number, fallback = 0): number {
	return Number.isFinite(value) ? value : fallback;
}

export function lerp(a: number, b: number, t: number): number {
	if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(t)) {
		return Number.isFinite(a) ? a : 0;
	}
	return a + (b - a) * t;
}

/** Fraction of `value` between `a` and `b`; `0` for a degenerate span. */
export function inverseLerp(a: number, b: number, value: number): number {
	if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(value)) return 0;
	const span = b - a;
	return Math.abs(span) < 1e-9 ? 0 : (value - a) / span;
}

export function smoothstep(edge0: number, edge1: number, value: number): number {
	if (!Number.isFinite(edge0) || !Number.isFinite(edge1) || Number.isNaN(value)) return 0;
	if (edge0 === edge1) return value < edge0 ? 0 : 1;
	const t = (value - edge0) / (edge1 - edge0);
	if (!(t > 0)) return 0;
	if (t >= 1) return 1;
	return t * t * (3 - 2 * t);
}

export function smootherstep(edge0: number, edge1: number, value: number): number {
	if (!Number.isFinite(edge0) || !Number.isFinite(edge1) || Number.isNaN(value)) return 0;
	if (edge0 === edge1) return value < edge0 ? 0 : 1;
	const t = (value - edge0) / (edge1 - edge0);
	if (!(t > 0)) return 0;
	if (t >= 1) return 1;
	return t * t * t * (t * (t * 6 - 15) + 10);
}

// ---------------------------------------------------------------------------
// Easing
// ---------------------------------------------------------------------------

export function easeInOutSine(t: number): number {
	const u = clamp01(t);
	return -(Math.cos(Math.PI * u) - 1) / 2;
}

export function easeOutCubic(t: number): number {
	const u = 1 - clamp01(t);
	return 1 - u * u * u;
}

export function easeInOutCubic(t: number): number {
	const u = clamp01(t);
	return u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2;
}

export function easeOutBack(t: number, overshoot = 1.70158): number {
	const u = clamp01(t);
	const c = Number.isFinite(overshoot) ? overshoot : 1.70158;
	const x = u - 1;
	return 1 + (c + 1) * x * x * x + c * x * x;
}

// ---------------------------------------------------------------------------
// Seeded random
// ---------------------------------------------------------------------------

/** A replayable random stream. `next()` is uniform in `[0, 1)`. */
export interface SeededRandom {
	readonly seed: number;
	next(): number;
	range(min: number, max: number): number;
	/** Inclusive integer range. */
	int(min: number, max: number): number;
	chance(probability: number): boolean;
	fork(salt?: number): SeededRandom;
}

/** Mulberry32: tiny, fast, and good enough for animation jitter. */
export function mulberry32(seed: number): () => number {
	let state = seed >>> 0;
	return function next(): number {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Xorshift32: an alternate stream for callers that prefer it. */
export function xorshift32(seed: number): () => number {
	let state = seed >>> 0;
	if (state === 0) state = 0x9e3779b9;
	return function next(): number {
		state ^= state << 13;
		state >>>= 0;
		state ^= state >>> 17;
		state ^= state << 5;
		state >>>= 0;
		return state / 4294967296;
	};
}

export function deriveSeed(seed: number, salt = 0): number {
	let h = (seed >>> 0) ^ Math.imul(salt | 0, 0x9e3779b1);
	h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
	h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
	h ^= h >>> 16;
	return h >>> 0;
}

export function createSeededRandom(seed: number): SeededRandom {
	const normalized = seed >>> 0;
	const next = mulberry32(normalized);
	return {
		seed: normalized,
		next,
		range(min: number, max: number): number {
			const lo = Number.isFinite(min) ? min : 0;
			const hi = Number.isFinite(max) ? max : lo;
			return lo + (hi - lo) * next();
		},
		int(min: number, max: number): number {
			const lo = Math.ceil(Number.isFinite(min) ? Math.min(min, max) : 0);
			const hi = Math.floor(Number.isFinite(max) ? Math.max(min, max) : lo);
			if (hi < lo) return lo;
			return lo + Math.floor(next() * (hi - lo + 1));
		},
		chance(probability: number): boolean {
			const p = clamp01(probability);
			if (p <= 0) return false;
			if (p >= 1) return true;
			return next() < p;
		},
		fork(salt = 0): SeededRandom {
			return createSeededRandom(deriveSeed(normalized, salt));
		},
	};
}

// ---------------------------------------------------------------------------
// Damping and springs
// ---------------------------------------------------------------------------

/**
 * Frame-rate independent exponential approach. `tauMs` is the time constant:
 * after `tauMs` the value has covered roughly 63% of the distance.
 */
export function damp(current: number, target: number, tauMs: number, deltaMs: number): number {
	const from = finiteOr(current, 0);
	const to = finiteOr(target, from);
	const tau = finiteOr(tauMs, 0);
	const dt = Math.max(0, finiteOr(deltaMs, 0));
	if (dt <= 0) return from;
	if (tau <= 0) return to;
	return from + (to - from) * (1 - Math.exp(-dt / tau));
}

export interface SpringOptions {
	/** Hooke constant. Higher is snappier. */
	readonly stiffness?: number;
	/** Viscous damping. Around `2 * sqrt(stiffness * mass)` is critical. */
	readonly damping?: number;
	readonly mass?: number;
	/** Absolute velocity limit in units per second. `0` disables the limit. */
	readonly maxVelocity?: number;
}

export interface SpringState {
	readonly value: number;
	readonly velocity: number;
}

const DEFAULT_SPRING: Required<SpringOptions> = {
	stiffness: 120,
	damping: 20,
	mass: 1,
	maxVelocity: 1000,
};

/**
 * One-dimensional damped spring. Semi-implicit Euler with a capped internal
 * step, so a single large delta cannot explode the simulation.
 */
export class ScalarSpring {
	private readonly stiffness: number;
	private readonly damping: number;
	private readonly mass: number;
	private readonly maxVelocity: number;
	private currentValue: number;
	private currentVelocity: number;

	constructor(initial = 0, options: SpringOptions = {}) {
		this.stiffness = Math.max(0.0001, finiteOr(options.stiffness ?? DEFAULT_SPRING.stiffness, DEFAULT_SPRING.stiffness));
		this.damping = Math.max(0, finiteOr(options.damping ?? DEFAULT_SPRING.damping, DEFAULT_SPRING.damping));
		this.mass = Math.max(0.0001, finiteOr(options.mass ?? DEFAULT_SPRING.mass, DEFAULT_SPRING.mass));
		this.maxVelocity = Math.max(0, finiteOr(options.maxVelocity ?? DEFAULT_SPRING.maxVelocity, DEFAULT_SPRING.maxVelocity));
		this.currentValue = finiteOr(initial, 0);
		this.currentVelocity = 0;
	}

	get value(): number {
		return this.currentValue;
	}

	get velocity(): number {
		return this.currentVelocity;
	}

	set(value: number, velocity = 0): void {
		this.currentValue = finiteOr(value, this.currentValue);
		this.currentVelocity = finiteOr(velocity, 0);
	}

	snap(value: number): void {
		this.currentValue = finiteOr(value, this.currentValue);
		this.currentVelocity = 0;
	}

	step(target: number, deltaMs: number): number {
		const goal = finiteOr(target, this.currentValue);
		const dt = clamp(finiteOr(deltaMs, 0), 0, 1000);
		if (dt <= 0) return this.currentValue;

		const steps = Math.min(64, Math.max(1, Math.ceil(dt / 8)));
		const h = dt / steps / 1000;
		const limit = this.maxVelocity > 0 ? this.maxVelocity : Number.POSITIVE_INFINITY;

		for (let i = 0; i < steps; i += 1) {
			const force = -this.stiffness * (this.currentValue - goal) - this.damping * this.currentVelocity;
			this.currentVelocity += (force / this.mass) * h;
			if (this.currentVelocity > limit) this.currentVelocity = limit;
			else if (this.currentVelocity < -limit) this.currentVelocity = -limit;
			this.currentValue += this.currentVelocity * h;
		}
		return this.currentValue;
	}
}

/** Stateless spring step, useful for tests and one-off values. */
export function springStep(
	value: number,
	velocity: number,
	target: number,
	deltaMs: number,
	options: SpringOptions = {},
): SpringState {
	const spring = new ScalarSpring(value, options);
	spring.set(value, velocity);
	const next = spring.step(target, deltaMs);
	return { value: next, velocity: spring.velocity };
}

// ---------------------------------------------------------------------------
// Low-frequency value noise
// ---------------------------------------------------------------------------

function hashUnit(index: number, seed: number): number {
	let h = Math.imul((index | 0) ^ (seed | 0), 0x27d4eb2d);
	h ^= h >>> 15;
	h = Math.imul(h, 0x85ebca6b);
	h ^= h >>> 13;
	h = Math.imul(h, 0xc2b2ae35);
	h ^= h >>> 16;
	return (h >>> 0) / 4294967296;
}

/** Deterministic lattice noise, returned in `[-1, 1]`. */
export function hashNoise(index: number, seed = 0): number {
	return hashUnit(Math.floor(finiteOr(index, 0)), seed | 0) * 2 - 1;
}

/** Smooth one-dimensional value noise in `[-1, 1]`. */
export function valueNoise1D(value: number, seed = 0): number {
	const x = finiteOr(value, 0);
	const base = Math.floor(x);
	const fraction = x - base;
	const eased = fraction * fraction * (3 - 2 * fraction);
	return lerp(hashNoise(base, seed), hashNoise(base + 1, seed), eased);
}

/** Layered value noise; used for organic idle drift. */
export function fbm1D(value: number, seed = 0, octaves = 3, lacunarity = 2, gain = 0.5): number {
	const count = clamp(Math.floor(finiteOr(octaves, 3)), 1, 8);
	const x = finiteOr(value, 0);
	let amplitude = 1;
	let frequency = 1;
	let total = 0;
	let normalizer = 0;
	for (let i = 0; i < count; i += 1) {
		total += valueNoise1D(x * frequency, seed + i * 131) * amplitude;
		normalizer += amplitude;
		amplitude *= clamp01(gain);
		frequency *= lacunarity > 0 ? lacunarity : 2;
	}
	return normalizer > 0 ? total / normalizer : 0;
}

/** Value noise sampled by wall-independent elapsed time and a period. */
export function lowFrequencyNoise(timeMs: number, periodMs: number, seed = 0): number {
	if (!Number.isFinite(timeMs) || !Number.isFinite(periodMs) || periodMs <= 0) return 0;
	return valueNoise1D(timeMs / periodMs, seed);
}

// ---------------------------------------------------------------------------
// Deterministic phases
// ---------------------------------------------------------------------------

/** Wrap an arbitrary phase into `[0, 1)`. */
export function wrapPhase(value: number): number {
	if (!Number.isFinite(value)) return 0;
	const wrapped = value % 1;
	return wrapped < 0 ? wrapped + 1 : wrapped;
}

/** Current phase in `[0, 1)` for a period and optional offset. */
export function phase01(timeMs: number, periodMs: number, offsetMs = 0): number {
	if (!Number.isFinite(timeMs) || !Number.isFinite(periodMs) || !Number.isFinite(offsetMs)) return 0;
	if (periodMs <= 0) return 0;
	return wrapPhase((timeMs + offsetMs) / periodMs);
}

export function sinePhase(timeMs: number, periodMs: number, offsetMs = 0): number {
	return Math.sin(phase01(timeMs, periodMs, offsetMs) * TAU);
}

/** Triangle wave in `[0, 1]`, peaking at half a period. */
export function trianglePhase(timeMs: number, periodMs: number, offsetMs = 0): number {
	const p = phase01(timeMs, periodMs, offsetMs);
	return p < 0.5 ? p * 2 : (1 - p) * 2;
}

/** Ping-pong wave in `[-1, 1]`. */
export function pingPongPhase(timeMs: number, periodMs: number, offsetMs = 0): number {
	return trianglePhase(timeMs, periodMs, offsetMs) * 2 - 1;
}
