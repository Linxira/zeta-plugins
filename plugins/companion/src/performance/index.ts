/**
 * Public surface of the companion performance core.
 *
 * Renderer adapters import `PerformanceFrame` (and the director) from here;
 * hosts only need the director factory. Internal helpers are exported because
 * they are independently testable and useful to custom adapters.
 */

export * from "./types.ts";

export {
	TAU,
	finiteOr,
	lerp,
	inverseLerp,
	smoothstep,
	smootherstep,
	easeInOutSine,
	easeOutCubic,
	easeInOutCubic,
	easeOutBack,
	mulberry32,
	xorshift32,
	deriveSeed,
	createSeededRandom,
	damp,
	springStep,
	ScalarSpring,
	hashNoise,
	valueNoise1D,
	fbm1D,
	lowFrequencyNoise,
	wrapPhase,
	phase01,
	sinePhase,
	trianglePhase,
	pingPongPhase,
} from "./math.ts";
export type { SeededRandom, SpringOptions, SpringState } from "./math.ts";

export * from "./blink.ts";
export * from "./gaze.ts";
export * from "./idle.ts";
export * from "./expression.ts";
export * from "./speech.ts";
export * from "./gesture.ts";
export * from "./director.ts";
