/**
 * Live2D adapter tests — handcrafted frames only, no director dependency.
 * Covers the standard character-parameter map, profile overrides, clamp/rest/
 * mirror behavior, gestures, and malformed profile fallback.
 */
import { describe, expect, test } from "bun:test";
import { createLive2DAdapter, mapFrameToLive2D } from "../src/adapters/live2d.ts";
import type {
	EmotionId,
	ExpressionFrame,
	GestureFrame,
	GestureId,
	PerformanceFrame,
	RendererProfile,
	Viseme,
} from "../src/performance/types.ts";

const EMOTION_WEIGHTS: Record<EmotionId, number> = {
	neutral: 1,
	happy: 0,
	sad: 0,
	angry: 0,
	surprised: 0,
	relaxed: 0,
	thinking: 0,
	shy: 0,
	excited: 0,
};

const NEUTRAL_VISEME_WEIGHTS: Record<Viseme, number> = {
	sil: 1,
	aa: 0,
	ih: 0,
	ou: 0,
	ee: 0,
	oh: 0,
};

const NEUTRAL_PARAMETERS: Record<string, number> = {
	ParamAngleX: 0,
	ParamAngleY: 0,
	ParamAngleZ: 0,
	ParamBodyAngleX: 0,
	ParamBodyAngleY: 0,
	ParamBodyAngleZ: 0,
	ParamEyeLOpen: 1,
	ParamEyeROpen: 1,
	ParamEyeBallX: 0,
	ParamEyeBallY: 0,
	ParamBrowLY: 0,
	ParamBrowRY: 0,
	ParamBrowLAngle: 0,
	ParamBrowRAngle: 0,
	ParamMouthOpenY: 0,
	ParamMouthForm: 0,
	ParamA: 0,
	ParamI: 0,
	ParamU: 0,
	ParamE: 0,
	ParamO: 0,
	ParamCheek: 0,
	ParamBreath: 0,
};

function neutralFrame(): PerformanceFrame {
	return {
		timeMs: 16,
		deltaMs: 16,
		expression: {
			target: "neutral",
			intensity: 0,
			weights: { ...EMOTION_WEIGHTS },
			micro: { brow: 0, cheek: 0, eyeSquint: 0, mouthAsymmetry: 0 },
		},
		gaze: {
			target: "camera",
			eyeX: 0,
			eyeY: 0,
			headYaw: 0,
			headPitch: 0,
			headRoll: 0,
			neckYaw: 0,
			neckPitch: 0,
			blink: 1,
		},
		body: { breath: 0, swayX: 0, swayY: 0, lean: 0, shoulderL: 0, shoulderR: 0, chest: 0 },
		mouth: {
			active: false,
			timeMs: 0,
			progress: 0,
			viseme: "sil",
			visemeWeights: { ...NEUTRAL_VISEME_WEIGHTS },
			mouthOpen: 0,
			mouthForm: 0,
			jaw: 0,
			emphasis: 0,
			pause: false,
			sentenceEnd: false,
		},
		gesture: null,
	};
}

interface FrameOverrides {
	expression?: Partial<Omit<ExpressionFrame, "micro">> & { micro?: Partial<ExpressionFrame["micro"]> };
	gaze?: Partial<PerformanceFrame["gaze"]>;
	body?: Partial<PerformanceFrame["body"]>;
	mouth?: Partial<PerformanceFrame["mouth"]>;
	gesture?: PerformanceFrame["gesture"];
}

function makeFrame(overrides: FrameOverrides = {}): PerformanceFrame {
	const base = neutralFrame();
	return {
		...base,
		expression: {
			...base.expression,
			...overrides.expression,
			micro: { ...base.expression.micro, ...overrides.expression?.micro },
		},
		gaze: { ...base.gaze, ...overrides.gaze },
		body: { ...base.body, ...overrides.body },
		mouth: { ...base.mouth, ...overrides.mouth },
		gesture: overrides.gesture === undefined ? base.gesture : overrides.gesture,
	};
}

function makeProfile(patch: Partial<RendererProfile> = {}): RendererProfile {
	return { id: "live2d-test", kind: "live2d", ...patch };
}

function makeGesture(id: GestureId, weight = 1): GestureFrame {
	return { id, phase: "stroke", progress: 0.5, weight, params: {} };
}

function expectFinite(parameters: Readonly<Record<string, number>>): void {
	for (const [name, value] of Object.entries(parameters)) {
		expect(Number.isFinite(value), `${name} must be finite`).toBe(true);
	}
}

describe("live2d adapter neutral mapping", () => {
	test("emits every standard parameter with neutral defaults", () => {
		const out = createLive2DAdapter().mapFrame(neutralFrame());
		expect(out.parameters).toEqual(NEUTRAL_PARAMETERS);
		expectFinite(out.parameters);
	});

	test("does not invent arm parameters without a profile mapping", () => {
		const out = createLive2DAdapter().mapFrame(makeFrame({ gesture: makeGesture("wave") }));
		expect("ParamArmL" in out.parameters).toBe(false);
		expect("ParamArmR" in out.parameters).toBe(false);
		expect("ParamHandL" in out.parameters).toBe(false);
		expect("ParamHandR" in out.parameters).toBe(false);
	});
});

describe("live2d adapter channel mapping", () => {
	test("maps head, body, eyes, brows, mouth, cheek, and breath", () => {
		const frame = makeFrame({
			gaze: { headYaw: 12, headPitch: -6, headRoll: 3, eyeX: 0.4, eyeY: -0.2, blink: 0.65 },
			body: { breath: 0.5, swayX: 0.1, swayY: -0.2, lean: 0.3, chest: 0.4 },
			expression: { micro: { brow: 0.2, cheek: 0.15 } },
			mouth: {
				mouthOpen: 0.7,
				mouthForm: -0.4,
				visemeWeights: { sil: 0, aa: 0.2, ih: 0.1, ou: 0.3, ee: 0.15, oh: 0.25 },
			},
		});
		const { parameters } = createLive2DAdapter().mapFrame(frame);

		expect(parameters.ParamAngleX).toBe(12);
		expect(parameters.ParamAngleY).toBe(-6);
		expect(parameters.ParamAngleZ).toBe(3);
		expect(parameters.ParamBodyAngleX).toBeCloseTo(0.4, 10);
		expect(parameters.ParamBodyAngleY).toBeCloseTo(-0.2, 10);
		expect(parameters.ParamBodyAngleZ).toBeCloseTo(0.7, 10);
		expect(parameters.ParamEyeLOpen).toBeCloseTo(0.65, 10);
		expect(parameters.ParamEyeROpen).toBeCloseTo(0.65, 10);
		expect(parameters.ParamEyeBallX).toBeCloseTo(0.4, 10);
		expect(parameters.ParamEyeBallY).toBeCloseTo(-0.2, 10);
		expect(parameters.ParamBrowLY).toBeCloseTo(0.2, 10);
		expect(parameters.ParamBrowRY).toBeCloseTo(0.2, 10);
		expect(parameters.ParamBrowLAngle).toBe(0);
		expect(parameters.ParamBrowRAngle).toBe(0);
		expect(parameters.ParamMouthOpenY).toBeCloseTo(0.7, 10);
		expect(parameters.ParamMouthForm).toBeCloseTo(-0.4, 10);
		expect(parameters.ParamA).toBeCloseTo(0.2, 10);
		expect(parameters.ParamI).toBeCloseTo(0.1, 10);
		expect(parameters.ParamU).toBeCloseTo(0.3, 10);
		expect(parameters.ParamE).toBeCloseTo(0.15, 10);
		expect(parameters.ParamO).toBeCloseTo(0.25, 10);
		expect(parameters.ParamCheek).toBeCloseTo(0.15, 10);
		expect(parameters.ParamBreath).toBeCloseTo(0.5, 10);
		expectFinite(parameters);
	});

	test("adds emotion brow lift/angle on top of micro.brow", () => {
		const surprised = createLive2DAdapter().mapFrame(
			makeFrame({ expression: { target: "surprised", intensity: 0.5, micro: { brow: 0.1 } } }),
		);
		expect(surprised.parameters.ParamBrowLY).toBeCloseTo(0.35, 10);
		expect(surprised.parameters.ParamBrowRY).toBeCloseTo(0.35, 10);
		expect(surprised.parameters.ParamBrowLAngle).toBeCloseTo(0, 10);
		expect(surprised.parameters.ParamBrowRAngle).toBeCloseTo(0, 10);

		const angry = createLive2DAdapter().mapFrame(
			makeFrame({ expression: { target: "angry", intensity: 1, micro: { brow: 0 } } }),
		);
		expect(angry.parameters.ParamBrowLY).toBeCloseTo(-0.3, 10);
		expect(angry.parameters.ParamBrowLAngle).toBeCloseTo(-0.45, 10);
		expect(angry.parameters.ParamBrowRAngle).toBeCloseTo(-0.45, 10);
	});

	test("maps all viseme weights to standard mouth parameters", () => {
		const { parameters } = createLive2DAdapter().mapFrame(
			makeFrame({
				mouth: {
					visemeWeights: { sil: 0, aa: 0.11, ih: 0.22, ou: 0.33, ee: 0.44, oh: 0.55 },
				},
			}),
		);
		expect(parameters.ParamA).toBeCloseTo(0.11, 10);
		expect(parameters.ParamI).toBeCloseTo(0.22, 10);
		expect(parameters.ParamU).toBeCloseTo(0.33, 10);
		expect(parameters.ParamE).toBeCloseTo(0.44, 10);
		expect(parameters.ParamO).toBeCloseTo(0.55, 10);
	});
});

describe("live2d adapter profiles", () => {
	test("honors semantic, standard-id, and short aliases from parameterMap", () => {
		const profile = makeProfile({
			parameterMap: {
				headYaw: "HeadYaw",
				ParamAngleY: "HeadPitch",
				angleZ: "HeadRoll",
				ParamEyeLOpen: "EyeL",
				eyeROpen: "EyeR",
				ParamEyeBallX: "GazeX",
				ParamBrowLY: "BrowLift",
				ParamMouthOpenY: "MouthOpen",
				ParamA: "MouthA",
				ParamArmR: "ArmRight",
			},
		});
		const frame = makeFrame({
			gaze: { headYaw: 10, headPitch: 4, headRoll: 2, eyeX: 0.3, blink: 0.8 },
			expression: { micro: { brow: 0.1 } },
			mouth: {
				mouthOpen: 0.6,
				visemeWeights: { sil: 0, aa: 0.5, ih: 0, ou: 0, ee: 0, oh: 0 },
			},
		});
		const { parameters } = createLive2DAdapter(profile).mapFrame(frame);

		expect(parameters.HeadYaw).toBe(10);
		expect(parameters.HeadPitch).toBe(4);
		expect(parameters.HeadRoll).toBe(2);
		expect(parameters.EyeL).toBeCloseTo(0.8, 10);
		expect(parameters.EyeR).toBeCloseTo(0.8, 10);
		expect(parameters.GazeX).toBeCloseTo(0.3, 10);
		expect(parameters.BrowLift).toBeCloseTo(0.1, 10);
		expect(parameters.ParamBrowRY).toBeCloseTo(0.1, 10);
		expect(parameters.MouthOpen).toBeCloseTo(0.6, 10);
		expect(parameters.MouthA).toBeCloseTo(0.5, 10);
		expect(parameters.ArmRight).toBe(0);

		for (const replaced of [
			"ParamAngleX",
			"ParamAngleY",
			"ParamAngleZ",
			"ParamEyeLOpen",
			"ParamEyeROpen",
			"ParamEyeBallX",
			"ParamBrowLY",
			"ParamMouthOpenY",
			"ParamA",
			"ParamArmR",
		]) {
			expect(replaced in parameters).toBe(false);
		}
	});

	test("uses visemeMap arrays and falls back when an entry is empty or malformed", () => {
		const profile = makeProfile({
			parameterMap: { ParamI: "MouthI" },
			visemeMap: {
				aa: ["MouthAa", "MouthAaAlt"],
				ih: [],
				ou: ["MouthOu"],
				ee: ["", "   "],
			},
		});
		const frame = makeFrame({
			mouth: {
				visemeWeights: { sil: 0, aa: 0.2, ih: 0.1, ou: 0.3, ee: 0.4, oh: 0.05 },
			},
		});
		const { parameters } = createLive2DAdapter(profile).mapFrame(frame);

		expect(parameters.MouthAa).toBeCloseTo(0.2, 10);
		expect(parameters.MouthAaAlt).toBeCloseTo(0.2, 10);
		expect(parameters.MouthI).toBeCloseTo(0.1, 10);
		expect(parameters.MouthOu).toBeCloseTo(0.3, 10);
		expect(parameters.ParamE).toBeCloseTo(0.4, 10);
		expect(parameters.ParamO).toBeCloseTo(0.05, 10);
		expect("ParamA" in parameters).toBe(false);
		expect("ParamI" in parameters).toBe(false);
		expect("ParamU" in parameters).toBe(false);
	});

	test("clamps ranges after mapping, supports reversed bounds, and clamps rest-only values", () => {
		const profile = makeProfile({
			parameterMap: {
				headYaw: "CustomYaw",
				ParamBodyAngleX: "CustomBodyX",
				ParamAngleZ: "CustomRoll",
				mouthForm: "CustomMouthForm",
			},
			ranges: {
				CustomYaw: { min: -5, max: 5 },
				ParamBodyAngleX: { min: -0.2, max: 0.2 },
				CustomRoll: { min: -2, max: -1 },
				CustomMouthForm: { min: 10, max: -10 },
				ParamExtra: { min: -1, max: 1 },
			},
			restPose: { ParamExtra: 3 },
		});
		const frame = makeFrame({
			gaze: { headYaw: 20, headRoll: 10 },
			body: { swayX: 0.5, lean: 0.2 },
			mouth: { mouthForm: 0.5 },
		});
		const { parameters } = createLive2DAdapter(profile).mapFrame(frame);

		expect(parameters.CustomYaw).toBe(5);
		expect(parameters.CustomBodyX).toBeCloseTo(0.2, 10);
		expect(parameters.CustomRoll).toBe(-1);
		expect(parameters.CustomMouthForm).toBeCloseTo(0.5, 10);
		expect(parameters.ParamExtra).toBe(1);
		expect("ParamAngleX" in parameters).toBe(false);
		expect("ParamBodyAngleX" in parameters).toBe(false);
		expect("ParamAngleZ" in parameters).toBe(false);
		expect("ParamMouthForm" in parameters).toBe(false);
	});

	test("keeps restPose extras and mapped arm rest values", () => {
		const profile = makeProfile({
			parameterMap: { headYaw: "HeadYaw", ParamArmR: "ArmR", ParamArmL: "ArmL" },
			restPose: { HeadYaw: 3, ArmR: 4, ArmL: 1, ParamExtra: 2, Bad: "x", AlsoBad: Number.NaN },
		});
		const { parameters } = createLive2DAdapter(profile).mapFrame(makeFrame({ gaze: { headYaw: 10 } }));

		expect(parameters.HeadYaw).toBe(10);
		expect(parameters.ArmR).toBe(4);
		expect(parameters.ArmL).toBe(1);
		expect(parameters.ParamExtra).toBe(2);
		expect("Bad" in parameters).toBe(false);
		expect("AlsoBad" in parameters).toBe(false);
		expect("ParamArmR" in parameters).toBe(false);
	});

	test("mirrors X/Z angles and eyeX, then applies ranges", () => {
		const profile = makeProfile({
			mirror: true,
			parameterMap: {
				headYaw: "Yaw",
				headPitch: "Pitch",
				headRoll: "Roll",
				eyeX: "GazeX",
				ParamBodyAngleZ: "BodyZ",
			},
			ranges: { Yaw: { min: -3, max: 3 } },
		});
		const frame = makeFrame({
			gaze: { headYaw: 10, headPitch: 4, headRoll: 6, eyeX: 0.4, eyeY: 0.2 },
			body: { swayX: 0.2, lean: 0.1, chest: 0.3 },
			mouth: { mouthForm: 0.2 },
		});
		const { parameters } = createLive2DAdapter(profile).mapFrame(frame);

		expect(parameters.Yaw).toBe(-3);
		expect(parameters.Pitch).toBe(4);
		expect(parameters.Roll).toBe(-6);
		expect(parameters.GazeX).toBeCloseTo(-0.4, 10);
		expect(parameters.ParamEyeBallY).toBeCloseTo(0.2, 10);
		expect(parameters.ParamBodyAngleX).toBeCloseTo(-0.3, 10);
		expect(parameters.BodyZ).toBeCloseTo(-0.4, 10);
		expect(parameters.ParamMouthForm).toBeCloseTo(0.2, 10);
	});
});

describe("live2d adapter gestures", () => {
	test("applies nod, tilt, lean, and shrug offsets scaled by weight", () => {
		const adapter = createLive2DAdapter();

		const nod = adapter.mapFrame(makeFrame({ gaze: { headPitch: 2 }, gesture: makeGesture("nod", 0.5) }));
		expect(nod.parameters.ParamAngleY).toBe(-2);
		expect(nod.parameters.ParamAngleX).toBe(0);

		const tilt = adapter.mapFrame(makeFrame({ gaze: { headRoll: 1 }, gesture: makeGesture("head_tilt", 0.5) }));
		expect(tilt.parameters.ParamAngleZ).toBe(5);

		const leanIn = adapter.mapFrame(makeFrame({ gesture: makeGesture("lean_in") }));
		expect(leanIn.parameters.ParamBodyAngleX).toBe(4);

		const leanBack = adapter.mapFrame(makeFrame({ gesture: makeGesture("lean_back") }));
		expect(leanBack.parameters.ParamBodyAngleX).toBe(-4);

		const shrug = adapter.mapFrame(makeFrame({ gesture: makeGesture("shrug", 0.5) }));
		expect(shrug.parameters.ParamBodyAngleY).toBe(1);
		expect(shrug.parameters.ParamBodyAngleZ).toBe(1.5);
	});

	test("emits arm gesture channels only when the profile maps them", () => {
		const profile = makeProfile({
			parameterMap: { armLeft: "ArmL", armRight: "ArmR", handLeft: "HandL", handRight: "HandR" },
		});
		const adapter = createLive2DAdapter(profile);

		const wave = adapter.mapFrame(makeFrame({ gesture: makeGesture("wave", 0.5) }));
		expect(wave.parameters.ArmR).toBe(7.5);
		expect(wave.parameters.HandR).toBe(5);
		expect(wave.parameters.ArmL).toBe(0);
		expect(wave.parameters.HandL).toBe(0);

		const point = adapter.mapFrame(makeFrame({ gesture: makeGesture("point") }));
		expect(point.parameters.ArmR).toBe(12);
		expect(point.parameters.HandR).toBe(6);

		const chest = adapter.mapFrame(makeFrame({ gesture: makeGesture("hand_to_chest") }));
		expect(chest.parameters.ArmL).toBe(18);
		expect(chest.parameters.HandL).toBe(10);

		const nod = adapter.mapFrame(makeFrame({ gesture: makeGesture("nod") }));
		expect(nod.parameters.ArmR).toBe(0);
		expect(nod.parameters.HandR).toBe(0);
	});

	test("supports a partial arm mapping without inventing missing slots", () => {
		const profile = makeProfile({ parameterMap: { armRight: "ArmR" } });
		const { parameters } = createLive2DAdapter(profile).mapFrame(makeFrame({ gesture: makeGesture("wave", 0.5) }));

		expect(parameters.ArmR).toBe(7.5);
		expect("HandR" in parameters).toBe(false);
		expect("ArmL" in parameters).toBe(false);
		expect("HandL" in parameters).toBe(false);
	});

	test("ignores unknown gesture ids without throwing", () => {
		const frame = {
			...neutralFrame(),
			gesture: { id: "moonwalk", phase: "stroke", progress: 0.5, weight: 1, params: {} },
		} as unknown as PerformanceFrame;
		const { parameters } = createLive2DAdapter().mapFrame(frame);
		expect(parameters.ParamAngleY).toBe(0);
		expect(parameters.ParamAngleZ).toBe(0);
		expectFinite(parameters);
	});
});

describe("live2d adapter safety", () => {
	test("falls back safely for malformed profile values", () => {
		const malformed = {
			id: 42,
			kind: "live2d",
			parameterMap: {
				headYaw: "ValidYaw",
				headPitch: 7,
				ParamAngleZ: "   ",
				ParamEyeLOpen: null,
				ParamA: 9,
				ParamArmR: {},
			},
			ranges: {
				ValidYaw: { min: "bad", max: 10 },
				ParamAngleX: { min: 10, max: -10 },
				ParamMouthOpenY: null,
				ParamCheek: { min: Number.NaN, max: 1 },
			},
			restPose: { Extra: Number.NaN, Bad: "3", ValidRest: 2 },
			mirror: "yes",
			visemeMap: {
				aa: "NotArray",
				ih: [],
				ou: [1, null, "MouthOu"],
				ee: ["MouthEe"],
			},
		} as unknown as RendererProfile;
		const frame = makeFrame({
			gaze: { headYaw: 20, headPitch: 7, headRoll: 3, blink: 0.5 },
			mouth: { visemeWeights: { sil: 0, aa: 0.2, ih: 0.1, ou: 0.3, ee: 0.4, oh: 0 } },
		});
		const { parameters } = createLive2DAdapter(malformed).mapFrame(frame);

		expect(parameters.ValidYaw).toBe(10);
		expect(parameters.ParamAngleY).toBe(7);
		expect(parameters.ParamAngleZ).toBe(3);
		expect(parameters.ParamEyeLOpen).toBeCloseTo(0.5, 10);
		expect(parameters.ParamA).toBeCloseTo(0.2, 10);
		expect(parameters.ParamI).toBeCloseTo(0.1, 10);
		expect(parameters.MouthOu).toBeCloseTo(0.3, 10);
		expect(parameters.MouthEe).toBeCloseTo(0.4, 10);
		expect(parameters.ValidRest).toBe(2);
		expect("Extra" in parameters).toBe(false);
		expect("Bad" in parameters).toBe(false);
		expect("ParamArmR" in parameters).toBe(false);
		expectFinite(parameters);
	});

	test("handles null profiles, non-record profile fields, and malformed frames", () => {
		const neutral = createLive2DAdapter(null as unknown as RendererProfile).mapFrame(neutralFrame());
		expect(neutral.parameters).toEqual(NEUTRAL_PARAMETERS);

		const arrayProfile = {
			id: "array-profile",
			kind: "live2d",
			parameterMap: [],
			ranges: [],
			restPose: [],
			mirror: 1,
		} as unknown as RendererProfile;
		const fromArray = createLive2DAdapter(arrayProfile).mapFrame(neutralFrame());
		expect(fromArray.parameters).toEqual(NEUTRAL_PARAMETERS);

		const base = neutralFrame();
		const malformedFrame = {
			...base,
			expression: {
				...base.expression,
				intensity: Number.NaN,
				micro: { ...base.expression.micro, brow: Number.POSITIVE_INFINITY, cheek: Number.NaN },
			},
			gaze: {
				...base.gaze,
				headYaw: Number.NaN,
				headPitch: Number.POSITIVE_INFINITY,
				headRoll: Number.NEGATIVE_INFINITY,
				eyeX: Number.NaN,
				eyeY: Number.POSITIVE_INFINITY,
				blink: Number.NaN,
			},
			body: {
				...base.body,
				breath: Number.NaN,
				swayX: Number.POSITIVE_INFINITY,
				swayY: Number.NEGATIVE_INFINITY,
				lean: Number.NaN,
				chest: Number.POSITIVE_INFINITY,
			},
			mouth: {
				...base.mouth,
				mouthOpen: Number.NaN,
				mouthForm: Number.POSITIVE_INFINITY,
				visemeWeights: { sil: 0, aa: Number.NaN, ih: Number.POSITIVE_INFINITY, ou: Number.NEGATIVE_INFINITY, ee: Number.NaN, oh: Number.POSITIVE_INFINITY },
			},
			gesture: { id: "moonwalk", phase: "stroke", progress: 0.5, weight: Number.POSITIVE_INFINITY, params: {} },
		} as unknown as PerformanceFrame;
		const { parameters } = createLive2DAdapter().mapFrame(malformedFrame);

		expect(parameters.ParamAngleX).toBe(0);
		expect(parameters.ParamAngleY).toBe(0);
		expect(parameters.ParamAngleZ).toBe(0);
		expect(parameters.ParamEyeLOpen).toBe(1);
		expect(parameters.ParamBrowLY).toBe(0);
		expect(parameters.ParamA).toBe(0);
		expect(parameters.ParamI).toBe(0);
		expect(parameters.ParamCheek).toBe(0);
		expect(parameters.ParamBreath).toBe(0);
		expectFinite(parameters);
	});

	test("mapFrameToLive2D matches a created adapter", () => {
		const profile = makeProfile({ parameterMap: { headYaw: "Yaw" }, ranges: { Yaw: { min: -2, max: 2 } } });
		const frame = makeFrame({ gaze: { headYaw: 9 } });
		expect(mapFrameToLive2D(frame, profile)).toEqual(createLive2DAdapter(profile).mapFrame(frame));
	});
});
