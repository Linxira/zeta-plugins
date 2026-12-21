/**
 * Companion performance-core tests.
 *
 * Offline and deterministic: every clock is supplied by the test, and random
 * behavior is always seeded. No host, renderer, network, or filesystem access.
 */
import { describe, expect, test } from "bun:test";
import {
	DEFAULT_EMOTION,
	VISEMES,
	BlinkController,
	ExpressionController,
	GESTURE_ATOMS,
	GazeController,
	GestureController,
	IdleController,
	ScalarSpring,
	SpeechPlayer,
	createPerformanceDirector,
	createSeededRandom,
	estimateVisemes,
	gesturePhaseAt,
	lerp,
	lowFrequencyNoise,
	phase01,
	smoothstep,
	valueNoise1D,
	type PerformanceFrame,
	type Viseme,
} from "../src/performance/index.ts";

function sumVisemes(weights: Readonly<Record<Viseme, number>>): number {
	let total = 0;
	for (const viseme of VISEMES) total += weights[viseme];
	return total;
}

function expectFiniteNumbers(value: unknown): void {
	if (typeof value === "number") {
		expect(Number.isFinite(value)).toBe(true);
		return;
	}
	if (Array.isArray(value)) {
		for (const item of value) expectFiniteNumbers(item);
		return;
	}
	if (value && typeof value === "object") {
		for (const item of Object.values(value)) expectFiniteNumbers(item);
	}
}

function expectFiniteFrame(frame: PerformanceFrame): void {
	expectFiniteNumbers(frame);
	expect(frame.expression.intensity).toBeGreaterThanOrEqual(0);
	expect(frame.expression.intensity).toBeLessThanOrEqual(1);
	expect(sumVisemes(frame.mouth.visemeWeights)).toBeCloseTo(1, 6);
	expect(frame.gaze.blink).toBeGreaterThanOrEqual(0);
	expect(frame.gaze.blink).toBeLessThanOrEqual(1);
	expect(frame.mouth.mouthOpen).toBeGreaterThanOrEqual(0);
	expect(frame.mouth.mouthOpen).toBeLessThanOrEqual(1);
	expect(frame.body.breath).toBeGreaterThanOrEqual(-1);
	expect(frame.body.breath).toBeLessThanOrEqual(1);
}

describe("math helpers", () => {
	test("clamp, lerp, smoothstep, noise, and phases are bounded", () => {
		expect(Math.abs(lerp(0, 10, 0.5) - 5)).toBeLessThan(1e-9);
		expect(smoothstep(0, 1, 0.5)).toBeCloseTo(0.5, 6);
		expect(smoothstep(0, 1, -2)).toBe(0);
		expect(smoothstep(0, 1, 4)).toBe(1);
		expect(phase01(1500, 1000)).toBeCloseTo(0.5, 6);
		expect(phase01(-250, 1000)).toBeCloseTo(0.75, 6);
		for (let i = 0; i < 200; i += 1) {
			expect(Math.abs(valueNoise1D(i * 0.137, 9))).toBeLessThanOrEqual(1);
			expect(Math.abs(lowFrequencyNoise(i * 31, 2100, 3))).toBeLessThanOrEqual(1);
		}
	});

	test("seeded RNG replays exactly", () => {
		const first = createSeededRandom(1234);
		const second = createSeededRandom(1234);
		const a: number[] = [];
		const b: number[] = [];
		for (let i = 0; i < 8; i += 1) {
			a.push(first.next());
			b.push(second.next());
		}
		expect(a).toEqual(b);
		for (const value of a) {
			expect(value).toBeGreaterThanOrEqual(0);
			expect(value).toBeLessThan(1);
		}
		expect(new Set(a).size).toBeGreaterThan(4);
	});

	test("damped spring converges without NaNs", () => {
		const spring = new ScalarSpring(0);
		for (let i = 0; i < 80; i += 1) spring.step(1, 10);
		expect(spring.value).toBeGreaterThan(0.9);
		expect(spring.value).toBeLessThan(1.2);
		expect(Number.isFinite(spring.velocity)).toBe(true);
	});
});

describe("blink", () => {
	test("openness stays in range and responds to arousal", () => {
		const neutral = new BlinkController({ seed: 7 });
		const high = new BlinkController({ seed: 7 });
		const low = new BlinkController({ seed: 7 });
		let minimum = 1;
		let maximum = 0;

		for (let elapsed = 0; elapsed < 120_000; elapsed += 10) {
			const openness = neutral.update(10, { arousal: 0, energy: 0.5 });
			minimum = Math.min(minimum, openness);
			maximum = Math.max(maximum, openness);
			high.update(10, { arousal: 1, emotion: "surprised", speaking: true, energy: 1 });
			low.update(10, { arousal: -1, emotion: "relaxed", speaking: false, energy: 0 });
		}

		expect(minimum).toBeGreaterThanOrEqual(0);
		expect(maximum).toBeLessThanOrEqual(1);
		expect(minimum).toBeLessThan(0.5);
		expect(neutral.blinkCount).toBeGreaterThan(3);
		expect(high.blinkCount).toBeGreaterThan(low.blinkCount * 2);
	});

	test("same seed replays the same openness track", () => {
		const first = new BlinkController({ seed: 99 });
		const second = new BlinkController({ seed: 99 });
		const a: number[] = [];
		const b: number[] = [];
		for (let i = 0; i < 600; i += 1) {
			a.push(first.update(16, { arousal: 0.4, emotion: "happy", speaking: true }));
			b.push(second.update(16, { arousal: 0.4, emotion: "happy", speaking: true }));
		}
		expect(a).toEqual(b);
	});
});

describe("gaze", () => {
	test("semantic targets move eyes and settle through phases", () => {
		const gaze = new GazeController({ seed: 11 });
		expect(gaze.setTarget("left")).toBe(true);
		expect(gaze.setTarget("left")).toBe(true);
		for (let i = 0; i < 40; i += 1) gaze.advance(10, 1);
		const left = gaze.snapshot();
		expect(left.target).toBe("left");
		expect(left.eyeX).toBeLessThan(-0.2);
		expect(left.headYaw).toBeLessThan(0);
		expect(["hold", "rest"]).toContain(gaze.phase);

		expect(gaze.setTarget("right")).toBe(true);
		for (let i = 0; i < 40; i += 1) gaze.advance(10, 1);
		const right = gaze.snapshot();
		expect(right.eyeX).toBeGreaterThan(0.2);
		expect(right.headYaw).toBeGreaterThan(0);
		expect(right.target).toBe("right");

		expect(gaze.setTarget("none")).toBe(true);
		for (let i = 0; i < 80; i += 1) gaze.advance(10, 0.4);
		const none = gaze.snapshot();
		expect(none.target).toBe("none");
		expect(Math.abs(none.eyeX)).toBeLessThan(0.12);
		expect(none.blink).toBeCloseTo(0.4, 6);
		expectFiniteNumbers(none);
	});

	test("unknown targets are rejected and no uniform random target appears", () => {
		const gaze = new GazeController({ seed: 3, initialTarget: "camera" });
		expect(gaze.setTarget("ceiling" as never)).toBe(false);
		for (let i = 0; i < 300; i += 1) {
			gaze.advance(16, 1);
			expect(gaze.target).toBe("camera");
		}
	});
});

describe("idle", () => {
	test("breathing stays continuous and in the authored bpm band", () => {
		const idle = new IdleController({ seed: 21 });
		let previous: number | null = null;
		let minimum = Number.POSITIVE_INFINITY;
		let maximum = Number.NEGATIVE_INFINITY;

		for (let i = 0; i < 500; i += 1) {
			const body = idle.update(16, {
				arousal: 0.2,
				energy: 0.6,
				speaking: i < 100,
				emotion: "neutral",
				valence: 0.1,
				affinity: 0.2,
			});
			expect(idle.bpm).toBeGreaterThanOrEqual(12);
			expect(idle.bpm).toBeLessThanOrEqual(18);
			expect(body.breath).toBeGreaterThanOrEqual(-1);
			expect(body.breath).toBeLessThanOrEqual(1);
			if (previous !== null) expect(Math.abs(body.breath - previous)).toBeLessThan(0.12);
			previous = body.breath;
			minimum = Math.min(minimum, body.breath);
			maximum = Math.max(maximum, body.breath);
			expectFiniteNumbers(body);
		}

		expect(maximum).toBeGreaterThan(0.15);
		expect(minimum).toBeLessThan(-0.15);
	});
});

describe("expression", () => {
	test("weights attack and release without preset snapping", () => {
		const expression = new ExpressionController({ seed: 5 });
		const happy = { valence: 1, arousal: 0.6, affinity: 0.5, dominance: 0.2 };

		expression.advance(30, happy);
		const early = expression.getWeight("happy");
		for (let i = 0; i < 140; i += 1) expression.advance(10, happy);
		const late = expression.getWeight("happy");

		expect(early).toBeGreaterThan(0);
		expect(late).toBeGreaterThan(early);
		expect(late).toBeGreaterThan(0.25);
		expect(expression.target).toBe("happy");
		const frame = expression.snapshot();
		let total = 0;
		for (const value of Object.values(frame.weights)) total += value;
		expect(total).toBeCloseTo(1, 6);
		expectFiniteNumbers(frame);

		expression.advance(30, DEFAULT_EMOTION);
		const releasing = expression.getWeight("happy");
		expect(releasing).toBeLessThan(late);
		expect(releasing).toBeGreaterThan(0);
		for (let i = 0; i < 300; i += 1) expression.advance(10, DEFAULT_EMOTION);
		expect(expression.getWeight("happy")).toBeLessThan(0.05);
		expect(expression.target).toBe("neutral");
	});
});

describe("speech", () => {
	test("text-only playback produces a deterministic weighted viseme track", () => {
		const timeline = {
			text: "Hello world, this is a test sentence.",
			startMs: 0,
			durationMs: 2000,
		};
		const first = new SpeechPlayer();
		const second = new SpeechPlayer();
		first.speak(timeline);
		second.speak(timeline);

		const sums: number[] = [];
		let sawVowel = false;
		for (let i = 0; i < 39; i += 1) {
			first.advance(50);
			second.advance(50);
			const a = first.sample();
			const b = second.sample();
			expect(a).toEqual(b);
			sums.push(sumVisemes(a.visemeWeights));
			if (a.viseme !== "sil") sawVowel = true;
		}

		expect(first.normalized?.visemes.length ?? 0).toBeGreaterThan(3);
		expect(sawVowel).toBe(true);
		for (const sum of sums) expect(sum).toBeCloseTo(1, 6);
	});

	test("explicit visemes coarticulate and stay normalized", () => {
		const player = new SpeechPlayer();
		player.speak({
			startMs: 0,
			durationMs: 1000,
			visemes: [
				{ atMs: 0, viseme: "aa" },
				{ atMs: 500, viseme: "ee" },
			],
		});
		player.advance(480);
		const frame = player.sample();
		expect(frame.active).toBe(true);
		expect(frame.visemeWeights.aa).toBeGreaterThan(0);
		expect(frame.visemeWeights.ee).toBeGreaterThan(0);
		expect(sumVisemes(frame.visemeWeights)).toBeCloseTo(1, 6);
		expect(frame.viseme).toBe("ee");
	});

	test("emphasis, pause, and sentence-end flags are extracted", () => {
		const player = new SpeechPlayer();
		player.speak({
			startMs: 0,
			durationMs: 2000,
			visemes: [{ atMs: 0, viseme: "aa" }],
			words: [{ text: "hello", startMs: 0, endMs: 400, emphasis: 0.9 }],
			pauses: [{ startMs: 500, endMs: 800 }],
			sentenceEnds: [1200],
		});

		player.advance(200);
		const emphasized = player.sample();
		expect(emphasized.emphasis).toBeGreaterThan(0.2);

		player.advance(400);
		const paused = player.sample();
		expect(paused.pause).toBe(true);
		expect(paused.mouthOpen).toBeLessThan(0.2);

		player.advance(600);
		const ended = player.sample();
		expect(ended.sentenceEnd).toBe(true);
		expect(ended.active).toBe(true);
	});

	test("estimateVisemes is stable and covers text", () => {
		const a = estimateVisemes("a quick brown fox", 0, 900);
		const b = estimateVisemes("a quick brown fox", 0, 900);
		expect(a).toEqual(b);
		expect(a.length).toBeGreaterThan(3);
		const last = a[a.length - 1] as { atMs: number };
		expect(last.atMs).toBeLessThanOrEqual(900);
	});

	test("the audio envelope drives mouth openness when present", () => {
		const player = new SpeechPlayer();
		player.speak({
			startMs: 0,
			durationMs: 1000,
			visemes: [{ atMs: 0, viseme: "aa" }],
			audioEnvelope: [0, 0.2, 1, 0.4],
			envelopeStepMs: 250,
		});
		player.advance(10);
		const quiet = player.sample().mouthOpen;
		player.advance(240);
		const rising = player.sample().mouthOpen;
		player.advance(250);
		const loud = player.sample().mouthOpen;

		expect(quiet).toBeLessThan(0.05);
		expect(rising).toBeGreaterThan(quiet + 0.15);
		expect(loud).toBeGreaterThan(rising);
	});
});

describe("gesture", () => {
	test("authored phases advance in order and cooldown blocks repeats", () => {
		const gesture = new GestureController({ seed: 2, autoTrigger: false });
		expect(gesture.requestGesture({ id: "nod", intensity: 1 })).toBe(true);
		expect(gesture.requestGesture({ id: "nod" })).toBe(false);

		expect(gesture.snapshot()?.phase).toBe("anticipation");
		gesture.advance(100);
		expect(gesture.snapshot()?.phase).toBe("stroke");
		gesture.advance(130);
		expect(gesture.snapshot()?.phase).toBe("hold");
		gesture.advance(80);
		expect(gesture.snapshot()?.phase).toBe("release");
		gesture.advance(150);
		expect(gesture.snapshot()).toBeNull();

		gesture.advance(300);
		expect(gesture.requestGesture({ id: "nod" })).toBe(true);
		expect(gesture.requestGesture({ id: "unknown" as never })).toBe(false);
	});

	test("params override and auto-trigger from a sentence boundary", () => {
		const gesture = new GestureController({ seed: 4, autoTrigger: false });
		expect(gesture.requestGesture({ id: "nod", params: { amplitude: 0.5 } })).toBe(true);
		expect(gesture.snapshot()?.params.amplitude).toBe(0.5);

		const automatic = new GestureController({ seed: 4 });
		automatic.advance(10, {
			speaking: true,
			sentenceEnd: true,
			emphasis: 0.8,
			emotion: "happy",
		});
		const frame = automatic.snapshot();
		expect(frame).not.toBeNull();
		expect(frame?.phase).toBe("anticipation");
		expect(["nod", "brow_flash", "head_tilt"]).toContain(frame?.id);
	});

	test("gesturePhaseAt exposes boundaries", () => {
		const nod = GESTURE_ATOMS.nod;
		expect(gesturePhaseAt(nod, 0)).toBe("anticipation");
		expect(gesturePhaseAt(nod, nod.anticipationMs)).toBe("stroke");
		expect(gesturePhaseAt(nod, nod.anticipationMs + nod.strokeMs)).toBe("hold");
		expect(
			gesturePhaseAt(nod, nod.anticipationMs + nod.strokeMs + nod.holdMs),
		).toBe("release");
	});
});

describe("director", () => {
	test("same seed and clock produce identical frames", () => {
		const timeline = {
			text: "Hello there. Let us check the rig.",
			startMs: 0,
			durationMs: 1600,
			words: [
				{ text: "Hello", startMs: 0, endMs: 300, emphasis: 0.8 },
				{ text: "there.", startMs: 350, endMs: 700, emphasis: 0.5 },
				{ text: "Let", startMs: 800, endMs: 950, emphasis: 0.3 },
				{ text: "us", startMs: 1000, endMs: 1100 },
				{ text: "check", startMs: 1150, endMs: 1300, emphasis: 0.6 },
				{ text: "the", startMs: 1350, endMs: 1420 },
				{ text: "rig.", startMs: 1450, endMs: 1600, emphasis: 0.4 },
			],
			pauses: [{ startMs: 700, endMs: 800 }],
			sentenceEnds: [700, 1600],
		};

		const make = () => {
			const director = createPerformanceDirector({ seed: 123, now: () => 0 });
			director.setEmotion({ valence: 0.4, arousal: 0.3, affinity: 0.4, dominance: 0.1 });
			director.setGaze("camera");
			director.speak(timeline);
			return director;
		};
		const first = make();
		const second = make();
		const framesA: PerformanceFrame[] = [];
		const framesB: PerformanceFrame[] = [];
		for (let i = 0; i < 200; i += 1) {
			framesA.push(first.tick(16));
			framesB.push(second.tick(16));
		}
		expect(JSON.stringify(framesA)).toBe(JSON.stringify(framesB));
	});

	test("large deltas substep to the same state as small deltas", () => {
		const timeline = {
			text: "Substeps keep lip sync stable.",
			startMs: 0,
			durationMs: 2000,
			words: [
				{ text: "Substeps", startMs: 0, endMs: 500, emphasis: 0.9 },
				{ text: "keep", startMs: 600, endMs: 800 },
				{ text: "lip", startMs: 850, endMs: 1000 },
				{ text: "sync", startMs: 1050, endMs: 1200 },
				{ text: "stable.", startMs: 1300, endMs: 2000, emphasis: 0.7 },
			],
			sentenceEnds: [2000],
		};
		const big = createPerformanceDirector({ seed: 77, now: () => 0 });
		const small = createPerformanceDirector({ seed: 77, now: () => 0 });
		big.speak(timeline);
		small.speak(timeline);

		for (let i = 0; i < 100; i += 1) {
			big.tick(100);
			for (let j = 0; j < 10; j += 1) small.tick(10);
		}

		expect(big.timeMs).toBe(small.timeMs);
		const bigFrame = { ...big.frame, deltaMs: 0 };
		const smallFrame = { ...small.frame, deltaMs: 0 };
		expect(bigFrame).toEqual(smallFrame);
		expectFiniteFrame(big.frame);
	});

	test("malformed timelines never throw and clamp inputs", () => {
		const director = createPerformanceDirector({ seed: 9, now: () => 0 });
		const malformed = {
			text: 99,
			startMs: "nope",
			durationMs: Number.NaN,
			visemes: "nope",
			words: [null, {}, { text: "x", startMs: 0, endMs: 100 }],
			pauses: [null, { startMs: 100, endMs: 50 }],
			sentenceEnds: [Number.NaN, Number.POSITIVE_INFINITY],
			audioEnvelope: [Number.NaN, Number.POSITIVE_INFINITY, -1, 2],
			envelopeStepMs: -4,
		};
		expect(() => director.speak(malformed as never)).not.toThrow();
		expect(() => director.tick(100)).not.toThrow();
		expectFiniteFrame(director.tick(100));

		expect(() =>
			director.speak({
				text: "still fine",
				startMs: 0,
				durationMs: 1000,
				visemes: [
					{ atMs: 200, viseme: "aa" },
					{ atMs: "bad", viseme: "zzz" },
					null,
				],
				words: [
					{ text: "still", startMs: 0, endMs: 350, emphasis: 3 },
					{ text: "fine", startMs: 400, endMs: 900, pitch: 5 },
				],
				pauses: [{ startMs: 950, endMs: 900 }],
				sentenceEnds: [900, "x"],
				audioEnvelope: [0, 1, Number.NaN, 0.5],
				envelopeStepMs: 0,
			} as never),
		).not.toThrow();

		for (let i = 0; i < 120; i += 1) expect(() => director.tick(10)).not.toThrow();
		expectFiniteFrame(director.frame);

		director.setEmotion({
			valence: 9,
			arousal: Number.NaN,
			affinity: -9,
			dominance: Number.POSITIVE_INFINITY,
		});
		const state = director.snapshot();
		expect(state.emotion.valence).toBe(1);
		expect(state.emotion.arousal).toBe(0);
		expect(state.emotion.affinity).toBe(-1);
		expect(state.emotion.dominance).toBe(0);
		director.setGaze("ceiling" as never);
		expect(director.gazeTarget).toBe("user");
		expect(director.requestGesture({ id: "unknown" } as never)).toBe(false);
	});

	test("speaking ends with the timeline clock and snapshots stay valid", () => {
		const director = createPerformanceDirector({ seed: 1, now: () => 0 });
		director.speak({ text: "short", startMs: 0, durationMs: 100 });
		expect(director.snapshot().speaking).toBe(true);
		expect(director.snapshot().frame.mouth.active).toBe(true);
		director.tick(100);
		const state = director.snapshot();
		expect(state.speaking).toBe(false);
		expect(state.frame.mouth.active).toBe(false);
		expect(state.frame.mouth.progress).toBe(1);
		expect(state.frame.mouth.sentenceEnd).toBe(true);
		expectFiniteFrame(state.frame);
		director.tick(10);
		expect(director.frame.mouth.sentenceEnd).toBe(false);
	});

	test("mutators refresh the snapshot frame immediately", () => {
		const director = createPerformanceDirector({ seed: 1, now: () => 0 });
		director.setGaze("left");
		expect(director.snapshot().frame.gaze.target).toBe("left");
		director.speak({ text: "hi", startMs: 0, durationMs: 500 });
		expect(director.snapshot().frame.mouth.active).toBe(true);
		expect(director.requestGesture({ id: "nod" })).toBe(true);
		expect(director.snapshot().frame.gesture?.id).toBe("nod");
		director.stopSpeaking();
		expect(director.snapshot().frame.mouth.active).toBe(false);
	});
});
