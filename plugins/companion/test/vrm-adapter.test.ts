/**
 * VRM adapter tests — dependency-free, offline, deterministic.
 *
 * Frames are handcrafted so each assertion describes one mapping rule rather
 * than a director implementation detail.
 */
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	DEFAULT_VRM_BONE_MAP,
	createVRMAdapter,
	mapFrameToVRM,
} from "../src/adapters/vrm.ts";
import {
	EMOTIONS,
	GESTURE_IDS,
	VISEMES,
	type EmotionId,
	type PerformanceFrame,
	type RendererProfile,
	type Viseme,
	type VRMChannelValues,
} from "../src/performance/types.ts";

// ---------------------------------------------------------------------------
// Handcrafted frame helpers
// ---------------------------------------------------------------------------

function emotionWeights(
	overrides: Partial<Record<EmotionId, number>> = {},
): Record<EmotionId, number> {
	const out = {} as Record<EmotionId, number>;
	for (const emotion of EMOTIONS) out[emotion] = overrides[emotion] ?? 0;
	return out;
}

function visemeWeights(
	overrides: Partial<Record<Viseme, number>> = {},
): Record<Viseme, number> {
	const out = {} as Record<Viseme, number>;
	for (const viseme of VISEMES) out[viseme] = overrides[viseme] ?? 0;
	return out;
}

interface FrameOverrides {
	expression?: Partial<PerformanceFrame["expression"]>;
	gaze?: Partial<PerformanceFrame["gaze"]>;
	body?: Partial<PerformanceFrame["body"]>;
	mouth?: Partial<PerformanceFrame["mouth"]>;
	gesture?: PerformanceFrame["gesture"];
}

function makeFrame(overrides: FrameOverrides = {}): PerformanceFrame {
	const expression: PerformanceFrame["expression"] = {
		target: "neutral",
		intensity: 1,
		weights: emotionWeights({ neutral: 1 }),
		micro: { brow: 0, cheek: 0, eyeSquint: 0, mouthAsymmetry: 0 },
		...overrides.expression,
	};
	const gaze: PerformanceFrame["gaze"] = {
		target: "camera",
		eyeX: 0,
		eyeY: 0,
		headYaw: 0,
		headPitch: 0,
		headRoll: 0,
		neckYaw: 0,
		neckPitch: 0,
		blink: 1,
		...overrides.gaze,
	};
	const body: PerformanceFrame["body"] = {
		breath: 0,
		swayX: 0,
		swayY: 0,
		lean: 0,
		shoulderL: 0,
		shoulderR: 0,
		chest: 0,
		...overrides.body,
	};
	const mouth: PerformanceFrame["mouth"] = {
		active: false,
		timeMs: 0,
		progress: 0,
		viseme: "sil",
		visemeWeights: visemeWeights({ sil: 1 }),
		mouthOpen: 0,
		mouthForm: 0,
		jaw: 0,
		emphasis: 0,
		pause: false,
		sentenceEnd: false,
		...overrides.mouth,
	};
	return {
		timeMs: 0,
		deltaMs: 16,
		expression,
		gaze,
		body,
		mouth,
		gesture: overrides.gesture ?? null,
	};
}

function totalOf(values: Record<Viseme, number>): number {
	let total = 0;
	for (const viseme of VISEMES) total += values[viseme];
	return total;
}

function expectFiniteBones(channels: VRMChannelValues): void {
	for (const [name, rotation] of Object.entries(channels.bones)) {
		expect(Number.isFinite(rotation.x), `${name}.x`).toBe(true);
		expect(Number.isFinite(rotation.y), `${name}.y`).toBe(true);
		expect(Number.isFinite(rotation.z), `${name}.z`).toBe(true);
		expect(Math.abs(rotation.x)).toBeLessThanOrEqual(30);
		expect(Math.abs(rotation.y)).toBeLessThanOrEqual(30);
		expect(Math.abs(rotation.z)).toBeLessThanOrEqual(30);
	}
}

// ---------------------------------------------------------------------------
// Neutral mapping
// ---------------------------------------------------------------------------

describe("neutral frame", () => {
	test("uses neutral expression, silence, zero bones, and a front look-at", () => {
		const channels = mapFrameToVRM(makeFrame());

		expect(channels.expressions).toEqual({
			neutral: 1,
			happy: 0,
			sad: 0,
			angry: 0,
			surprised: 0,
			relaxed: 0,
			thinking: 0,
			shy: 0,
			excited: 0,
			brow: 0,
			cheek: 0,
			eyeSquint: 0,
			mouthAsymmetry: 0,
			blink: 0,
		});
		expect(channels.visemes).toEqual({
			sil: 1,
			aa: 0,
			ih: 0,
			ou: 0,
			ee: 0,
			oh: 0,
		});

		for (const semantic of Object.keys(DEFAULT_VRM_BONE_MAP)) {
			const bone = DEFAULT_VRM_BONE_MAP[semantic as keyof typeof DEFAULT_VRM_BONE_MAP];
			expect(channels.bones[bone]).toEqual({ x: 0, y: 0, z: 0 });
		}
		expect(Object.keys(channels.bones)).toHaveLength(12);
		expect(channels.lookAt).not.toBeNull();
		expect(channels.lookAt?.x).toBe(0);
		expect(channels.lookAt?.z).toBeGreaterThan(0);
		expectFiniteBones(channels);
	});
});

// ---------------------------------------------------------------------------
// Expressions
// ---------------------------------------------------------------------------

describe("expressions", () => {
	test("blends emotion weights and adds micro-expression channels", () => {
		const channels = mapFrameToVRM(
			makeFrame({
				expression: {
					target: "happy",
					intensity: 0.9,
					weights: emotionWeights({ neutral: 0.15, happy: 0.6, relaxed: 0.25 }),
					micro: {
						brow: 0.5,
						cheek: 0.4,
						eyeSquint: 0.3,
						mouthAsymmetry: 0.2,
					},
				},
			}),
		);

		expect(channels.expressions.neutral).toBeCloseTo(0.15, 4);
		expect(channels.expressions.happy).toBeCloseTo(0.6, 4);
		expect(channels.expressions.relaxed).toBeCloseTo(0.25, 4);
		expect(channels.expressions.sad).toBe(0);
		expect(channels.expressions.angry).toBe(0);
		expect(channels.expressions.brow).toBeCloseTo(0.5, 4);
		expect(channels.expressions.cheek).toBeCloseTo(0.4, 4);
		expect(channels.expressions.eyeSquint).toBeCloseTo(0.3, 4);
		expect(channels.expressions.mouthAsymmetry).toBeCloseTo(0.2, 4);
	});

	test("falls back to target and intensity when weights are absent", () => {
		const channels = mapFrameToVRM(
			makeFrame({
				expression: {
					target: "angry",
					intensity: 0.75,
					weights: emotionWeights(),
					micro: { brow: 0, cheek: 0, eyeSquint: 0, mouthAsymmetry: 0 },
				},
			}),
		);

		expect(channels.expressions.angry).toBeCloseTo(0.75, 4);
		expect(channels.expressions.neutral).toBeCloseTo(0.25, 4);
	});

	test("maps lid openness to the VRM blink expression", () => {
		const quarterOpen = mapFrameToVRM(makeFrame({ gaze: { blink: 0.25 } }));
		expect(quarterOpen.expressions.blink).toBeCloseTo(0.75, 4);

		const closed = mapFrameToVRM(makeFrame({ gaze: { blink: 0 } }));
		expect(closed.expressions.blink).toBe(1);

		const malformed = mapFrameToVRM(makeFrame({ gaze: { blink: Number.NaN } }));
		expect(malformed.expressions.blink).toBe(0);
	});

	test("brow flash rides the brow channel", () => {
		const channels = mapFrameToVRM(
			makeFrame({
				expression: {
					target: "neutral",
					intensity: 1,
					weights: emotionWeights({ neutral: 1 }),
					micro: { brow: 0.2, cheek: 0, eyeSquint: 0, mouthAsymmetry: 0 },
				},
				gesture: {
					id: "brow_flash",
					phase: "stroke",
					progress: 0.5,
					weight: 1,
					params: { raise: 0.5 },
				},
			}),
		);

		expect(channels.expressions.brow).toBeCloseTo(0.5, 4);
	});
});

// ---------------------------------------------------------------------------
// Visemes and jaw
// ---------------------------------------------------------------------------

describe("visemes", () => {
	test("maps viseme weights and adds jaw opening to aa", () => {
		const channels = mapFrameToVRM(
			makeFrame({
				mouth: {
					active: true,
					viseme: "aa",
					visemeWeights: visemeWeights({ aa: 0.5, oh: 0.4 }),
					jaw: 0.5,
				},
			}),
		);

		// aa = .5 + .5 * .6 = .8; combined .8 + .4 = 1.2, scaled back to 1.
		expect(channels.visemes.aa).toBeCloseTo(2 / 3, 3);
		expect(channels.visemes.oh).toBeCloseTo(1 / 3, 3);
		expect(channels.visemes.sil).toBe(0);
		expect(totalOf(channels.visemes)).toBeCloseTo(1, 4);
	});

	test("keeps ordinary viseme weights unchanged below the sum bound", () => {
		const channels = mapFrameToVRM(
			makeFrame({
				mouth: {
					visemeWeights: visemeWeights({
						sil: 0.5,
						ih: 0.2,
						ou: 0.1,
						ee: 0.05,
						oh: 0.15,
					}),
				},
			}),
		);

		expect(channels.visemes).toEqual({
			sil: 0.5,
			aa: 0,
			ih: 0.2,
			ou: 0.1,
			ee: 0.05,
			oh: 0.15,
		});
	});

	test("defaults to silence and bounds malformed weights", () => {
		const silence = mapFrameToVRM(
			makeFrame({ mouth: { visemeWeights: visemeWeights() } }),
		);
		expect(silence.visemes.sil).toBe(1);

		const malformed = mapFrameToVRM(
			makeFrame({
				mouth: {
					visemeWeights: {
						sil: 0.1,
						aa: Number.NaN,
						ih: Number.POSITIVE_INFINITY,
						ou: -3,
						ee: 9,
						oh: 0.2,
					},
					jaw: Number.NaN,
				},
			}),
		);

		for (const viseme of VISEMES) {
			expect(Number.isFinite(malformed.visemes[viseme])).toBe(true);
			expect(malformed.visemes[viseme]).toBeGreaterThanOrEqual(0);
			expect(malformed.visemes[viseme]).toBeLessThanOrEqual(1);
		}
		expect(totalOf(malformed.visemes)).toBeLessThanOrEqual(1.0001);
	});
});

// ---------------------------------------------------------------------------
// Head, neck, body, and gestures
// ---------------------------------------------------------------------------

describe("bones", () => {
	test("maps gaze to head and explicit neck rotations", () => {
		// Director split: 64% of total yaw/pitch on the head, 36% on the neck.
		const channels = mapFrameToVRM(
			makeFrame({
				gaze: {
					headYaw: 7.68,
					headPitch: 3.84,
					headRoll: 8,
					neckYaw: 4.32,
					neckPitch: 2.16,
				},
			}),
		);

		expect(channels.bones.head).toEqual({ x: 3.84, y: 7.68, z: 8 });
		expect(channels.bones.neck).toEqual({ x: 2.16, y: 4.32, z: 3.2 });
		const neckShare =
			(channels.bones.neck?.y ?? 0) /
			((channels.bones.head?.y ?? 0) + (channels.bones.neck?.y ?? 0));
		expect(neckShare).toBeGreaterThanOrEqual(0.35);
		expect(neckShare).toBeLessThanOrEqual(0.5);

		const explicitNeck = mapFrameToVRM(
			makeFrame({
				gaze: {
					headYaw: 12,
					headPitch: 6,
					headRoll: 8,
					neckYaw: 2,
					neckPitch: 1,
				},
			}),
		);
		expect(explicitNeck.bones.head).toEqual({ x: 6, y: 12, z: 8 });
		expect(explicitNeck.bones.neck).toEqual({ x: 1, y: 2, z: 3.2 });
	});

	test("maps breath, sway, lean, and shoulders to spine and chest", () => {
		const channels = mapFrameToVRM(
			makeFrame({
				body: {
					breath: 0.4,
					swayX: 0.5,
					swayY: 0.2,
					lean: 0.3,
					shoulderL: 0.5,
					shoulderR: 0.4,
					chest: 0.2,
				},
			}),
		);

		expect(channels.bones.spine?.x).toBeCloseTo(1.74, 4);
		expect(channels.bones.spine?.y).toBeCloseTo(0.6, 4);
		expect(channels.bones.spine?.z).toBeCloseTo(1.5, 4);
		expect(channels.bones.chest?.x).toBeCloseTo(0.06, 4);
		expect(channels.bones.chest?.y).toBeCloseTo(0.5, 4);
		expect(channels.bones.chest?.z).toBeCloseTo(0.6, 4);
		expect(channels.bones.leftShoulder?.z).toBeCloseTo(2.5, 4);
		expect(channels.bones.rightShoulder?.z).toBeCloseTo(-2, 4);
		expectFiniteBones(channels);
	});

	test("maps gesture weight and params to shoulders, arms, and hands", () => {
		const strong = mapFrameToVRM(
			makeFrame({
				gesture: {
					id: "wave",
					phase: "stroke",
					progress: 0.5,
					weight: 0.8,
					params: { raise: 0.5, bend: 0.5, swing: 0.5 },
				},
			}),
		);
		expect(strong.bones.rightShoulder?.z).toBeCloseTo(-4, 4);
		expect(strong.bones.rightUpperArm).toEqual({ x: 0, y: 1.2, z: -9.6 });
		expect(strong.bones.rightLowerArm?.z).toBeCloseTo(-6.4, 4);
		expect(strong.bones.rightHand?.y).toBeCloseTo(0.8, 4);
		expect(strong.bones.rightHand?.z).toBeCloseTo(-1.6, 4);
		expect(strong.bones.leftUpperArm).toEqual({ x: 0, y: 0, z: 0 });

		const weak = mapFrameToVRM(
			makeFrame({
				gesture: {
					id: "wave",
					phase: "stroke",
					progress: 0.5,
					weight: 0.4,
					params: { raise: 0.5, bend: 0.5, swing: 0.5 },
				},
			}),
		);
		expect(weak.bones.rightUpperArm?.z).toBeCloseTo(-4.8, 4);
		expect(weak.bones.rightUpperArm?.y).toBeCloseTo(0.6, 4);

		const aliased = mapFrameToVRM(
			makeFrame({
				gesture: {
					id: "wave",
					phase: "stroke",
					progress: 0.5,
					weight: 0.8,
					params: { amount: 0.5, curve: 0.5, side: 0.5 },
				},
			}),
		);
		expect(aliased.bones.rightUpperArm?.z).toBeCloseTo(-9.6, 4);
		expect(aliased.bones.rightHand?.y).toBeCloseTo(0.8, 4);

		const shrug = mapFrameToVRM(
			makeFrame({
				gesture: {
					id: "shrug",
					phase: "hold",
					progress: 0.5,
					weight: 0.5,
					params: { raise: 0.8 },
				},
			}),
		);
		expect(shrug.bones.leftShoulder?.z).toBeGreaterThan(0);
		expect(shrug.bones.rightShoulder?.z).toBeLessThan(0);
		expectFiniteBones(shrug);
	});

	test("clamps extreme gaze and gesture inputs", () => {
		const channels = mapFrameToVRM(
			makeFrame({
				gaze: {
					headYaw: 500,
					headPitch: -500,
					headRoll: 500,
					neckYaw: 500,
					neckPitch: 500,
				},
				gesture: {
					id: "wave",
					phase: "stroke",
					progress: 1,
					weight: 5,
					params: { raise: 5, bend: 5, swing: 5 },
				},
			}),
		);
		expectFiniteBones(channels);
	});

	test("consumes authored gesture params for tilt, side, and amount", () => {
		const tilt = mapFrameToVRM(
			makeFrame({
				gesture: {
					id: "head_tilt",
					phase: "hold",
					progress: 0.5,
					weight: 1,
					params: { angle: 12 },
				},
			}),
		);
		expect(tilt.bones.head?.z).toBeCloseTo(12, 4);
		expect(tilt.bones.neck?.z).toBeCloseTo(4.2, 4);

		const point = mapFrameToVRM(
			makeFrame({
				gesture: {
					id: "point",
					phase: "stroke",
					progress: 0.5,
					weight: 1,
					params: { side: -1 },
				},
			}),
		);
		expect(point.bones.leftUpperArm?.x).toBeCloseTo(16, 4);
		expect(point.bones.rightUpperArm?.x).toBe(0);

		const handToChest = mapFrameToVRM(
			makeFrame({
				gesture: {
					id: "hand_to_chest",
					phase: "hold",
					progress: 0.5,
					weight: 1,
					params: { side: -1 },
				},
			}),
		);
		expect(handToChest.bones.leftUpperArm?.z).toBeCloseTo(8, 4);
		expect(handToChest.bones.rightUpperArm?.z).toBe(0);

		const lean = mapFrameToVRM(
			makeFrame({
				gesture: {
					id: "lean_in",
					phase: "stroke",
					progress: 0.5,
					weight: 1,
					params: { amount: 0.5, chest: 0.2 },
				},
			}),
		);
		expect(lean.bones.spine?.x).toBeCloseTo(2.5, 4);
		expect(lean.bones.chest?.x).toBeCloseTo(0.6, 4);
	});

	test("keeps every declared gesture finite and bounded", () => {
		for (const id of GESTURE_IDS) {
			const channels = mapFrameToVRM(
				makeFrame({
					gesture: {
						id,
						phase: "stroke",
						progress: 0.5,
						weight: 1,
						params: {},
					},
				}),
			);
			expectFiniteBones(channels);
			const moved = Object.values(channels.bones).some(
				(rotation) => rotation.x !== 0 || rotation.y !== 0 || rotation.z !== 0,
			);
			expect(moved).toBe(id !== "brow_flash");
		}
	});
});

// ---------------------------------------------------------------------------
// Look-at
// ---------------------------------------------------------------------------

describe("lookAt", () => {
	test("maps front, thought, screen, side, and none targets", () => {
		const front = mapFrameToVRM(makeFrame({ gaze: { target: "camera" } })).lookAt;
		const user = mapFrameToVRM(makeFrame({ gaze: { target: "user" } })).lookAt;
		const speaker = mapFrameToVRM(makeFrame({ gaze: { target: "speaker" } })).lookAt;
		const thought = mapFrameToVRM(makeFrame({ gaze: { target: "thought" } })).lookAt;
		const screen = mapFrameToVRM(makeFrame({ gaze: { target: "screen" } })).lookAt;
		const left = mapFrameToVRM(makeFrame({ gaze: { target: "left" } })).lookAt;
		const right = mapFrameToVRM(makeFrame({ gaze: { target: "right" } })).lookAt;
		const none = mapFrameToVRM(makeFrame({ gaze: { target: "none" } })).lookAt;

		expect(front).not.toBeNull();
		expect(user).toEqual(front);
		expect(speaker).toEqual(front);
		expect(thought?.x).not.toBe(front?.x);
		expect(thought?.y).toBeGreaterThan(front?.y ?? 0);
		expect(screen?.z).toBeGreaterThan(front?.z ?? 0);
		expect(left?.x).toBeLessThan(0);
		expect(right?.x).toBeGreaterThan(0);
		expect(none).toBeNull();
	});
});

// ---------------------------------------------------------------------------
// Profiles
// ---------------------------------------------------------------------------

describe("renderer profiles", () => {
	const customProfile: RendererProfile = {
		id: "custom-vrm",
		kind: "vrm",
		expressionMap: { neutral: "Base", happy: "Joy", surprised: "Joy" },
		parameterMap: { brow: "BrowUp" },
		boneMap: {
			head: "J_Head",
			neck: "J_Neck",
			spine: "J_Spine",
			chest: "J_Chest",
			leftShoulder: "J_L_Shoulder",
			rightShoulder: "J_R_Shoulder",
			leftUpperArm: "J_L_UpperArm",
			rightUpperArm: "J_R_UpperArm",
			leftLowerArm: "J_L_LowerArm",
			rightLowerArm: "J_R_LowerArm",
			leftHand: "J_L_Hand",
			rightHand: "J_R_Hand",
		},
		ranges: {
			head: { min: -5, max: 5 },
			"J_Neck": { min: -3, max: 3 },
			spine: { min: 10, max: -10 },
		},
		mirror: true,
	};

	function customFrame(): PerformanceFrame {
		return makeFrame({
			expression: {
				target: "happy",
				intensity: 1,
				weights: emotionWeights({ neutral: 0.2, happy: 0.6, surprised: 0.4 }),
				micro: { brow: 0.5, cheek: 0, eyeSquint: 0, mouthAsymmetry: 0 },
			},
			gaze: {
				target: "left",
				headYaw: 20,
				headPitch: 12,
				neckYaw: 8,
				neckPitch: 6,
			},
			body: { lean: 1 },
			gesture: {
				id: "wave",
				phase: "stroke",
				progress: 0.5,
				weight: 1,
				params: {},
			},
		});
	}

	test("applies expression and bone aliases, ranges, and mirror", () => {
		const channels = mapFrameToVRM(customFrame(), customProfile);

		// happy and surprised alias one channel; the additive weight is capped.
		expect(channels.expressions.Joy).toBe(1);
		expect(channels.expressions.Base).toBeCloseTo(0.2, 4);
		expect(channels.expressions.BrowUp).toBeCloseTo(0.5, 4);
		expect(channels.expressions.happy).toBeUndefined();
		expect(channels.expressions.brow).toBeUndefined();

		// Mirror inverts yaw/roll, swaps limbs, and then applies semantic ranges.
		expect(channels.bones.J_Head).toEqual({ x: 5, y: -5, z: 0 });
		expect(channels.bones.J_Neck).toEqual({ x: 3, y: -3, z: 0 });
		expect(channels.bones.J_Spine?.x).toBeCloseTo(4, 4);
		expect(channels.bones.head).toBeUndefined();

		// The right-arm wave (default amplitude .8) is mirrored onto the left arm.
		expect(channels.bones.J_L_Shoulder?.z).toBeCloseTo(8, 4);
		expect(channels.bones.J_L_UpperArm?.z).toBeCloseTo(19.2, 4);
		expect(channels.bones.J_L_UpperArm?.y).toBeCloseTo(-2.4, 4);
		expect(channels.bones.J_R_UpperArm).toEqual({ x: 0, y: 0, z: 0 });

		// Left look-at is mirrored to the model's right.
		expect(channels.lookAt?.x).toBeCloseTo(0.65, 4);
		expectFiniteBones(channels);
	});

	test("applies ranges to expression and viseme channels", () => {
		const profile = {
			id: "range-calibrated",
			kind: "vrm",
			ranges: {
				happy: { min: 0, max: 0.5 },
				aa: { min: 0, max: 0.4 },
			},
		} as RendererProfile;
		const channels = mapFrameToVRM(
			makeFrame({
				expression: {
					target: "happy",
					intensity: 1,
					weights: emotionWeights({ happy: 1 }),
					micro: { brow: 0, cheek: 0, eyeSquint: 0, mouthAsymmetry: 0 },
				},
				mouth: { visemeWeights: visemeWeights({ aa: 0.8, oh: 0.2 }) },
			}),
			profile,
		);

		expect(channels.expressions.happy).toBeCloseTo(0.5, 4);
		expect(channels.visemes.aa).toBeCloseTo(0.4, 4);
		expect(channels.visemes.oh).toBeCloseTo(0.2, 4);
	});

	test("factory output matches the direct mapper", () => {
		const adapter = createVRMAdapter(customProfile);
		expect(adapter.mapFrame(customFrame())).toEqual(
			mapFrameToVRM(customFrame(), customProfile),
		);
	});

	test("malformed profiles fall back to defaults without throwing", () => {
		const malformed = {
			id: 7,
			kind: "not-a-vrm",
			expressionMap: {
				neutral: "Base",
				happy: 42,
				sad: "   ",
				angry: "__proto__",
			},
			parameterMap: { brow: {} },
			boneMap: {
				head: "",
				neck: 42,
				leftUpperArm: "   ",
				rightUpperArm: null,
			},
			ranges: {
				head: { min: "x", max: 5 },
				spine: { min: 0.5, max: -0.5 },
				chest: [0, 1],
			},
			mirror: "yes",
		} as unknown as RendererProfile;

		const channels = mapFrameToVRM(
			makeFrame({
				expression: {
					target: "neutral",
					intensity: 1,
					weights: emotionWeights({ neutral: 1 }),
					micro: { brow: 0, cheek: 0, eyeSquint: 0, mouthAsymmetry: 0 },
				},
				gaze: { headYaw: 20 },
				body: { lean: 1 },
				gesture: {
					id: "wave",
					phase: "stroke",
					progress: 0.5,
					weight: 1,
					params: {},
				},
			}),
			malformed,
		);

		expect(channels.expressions.Base).toBe(1);
		expect(channels.expressions.brow).toBe(0);
		expect(channels.expressions.happy).toBe(0);
		expect(channels.expressions.sad).toBe(0);
		expect(channels.expressions.angry).toBe(0);
		expect(Object.prototype.hasOwnProperty.call(channels.expressions, "__proto__")).toBe(
			false,
		);

		// Invalid names fall back to VRM defaults; the reversed range is sorted.
		expect(channels.bones.head).toBeDefined();
		expect(channels.bones.neck).toBeDefined();
		expect(channels.bones.leftUpperArm).toBeDefined();
		expect(channels.bones.rightUpperArm).toBeDefined();
		expect(channels.bones.spine?.x).toBeCloseTo(0.5, 4);

		// `mirror: "yes"` is not a boolean, so the pose stays unmirrored.
		expect(channels.bones.head?.y).toBeCloseTo(20, 4);
		expect(channels.bones.rightUpperArm?.z).toBeLessThan(0);
		expect(channels.bones.leftUpperArm?.z).toBe(0);
		expectFiniteBones(channels);
	});

	test("hostile profile getters and null profiles never throw", () => {
		const hostile: Record<string, unknown> = {};
		Object.defineProperty(hostile, "expressionMap", {
			get() {
				throw new Error("boom");
			},
		});
		Object.defineProperty(hostile, "ranges", {
			get() {
				throw new Error("boom");
			},
		});

		expect(() =>
			mapFrameToVRM(makeFrame(), hostile as unknown as RendererProfile),
		).not.toThrow();
		expect(() =>
			mapFrameToVRM(makeFrame(), null as unknown as RendererProfile),
		).not.toThrow();

		const channels = mapFrameToVRM(
			makeFrame(),
			hostile as unknown as RendererProfile,
		);
		expect(channels.expressions.neutral).toBe(1);
		expect(channels.bones.head).toEqual({ x: 0, y: 0, z: 0 });
	});
});

// ---------------------------------------------------------------------------
// Renderer neutrality
// ---------------------------------------------------------------------------

describe("renderer neutrality", () => {
	test("imports only the shared performance contract", () => {
		const source = fs.readFileSync(
			path.resolve(import.meta.dir, "../src/adapters/vrm.ts"),
			"utf8",
		);
		const specifiers = [...source.matchAll(/from\s+["']([^"']+)["']/g)].map(
			(match) => match[1],
		);
		expect(specifiers).toEqual(["../performance/types.ts"]);
		expect(source).not.toMatch(/@pixiv|three-vrm|from\s+["']three["']/);
	});
});
