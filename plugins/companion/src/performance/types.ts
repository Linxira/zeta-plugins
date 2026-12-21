/**
 * Shared performance contract for the companion performance layer.
 *
 * This file is intentionally dependency-free and renderer-neutral. The
 * performance director produces `PerformanceFrame` values; the Live2D and VRM
 * adapters map those values to their renderer channels. Neither side may add
 * renderer-specific fields here without updating both adapters.
 */

export const VISEMES = ["sil", "aa", "ih", "ou", "ee", "oh"] as const;
export type Viseme = (typeof VISEMES)[number];

export const EMOTIONS = [
	"neutral",
	"happy",
	"sad",
	"angry",
	"surprised",
	"relaxed",
	"thinking",
	"shy",
	"excited",
] as const;
export type EmotionId = (typeof EMOTIONS)[number];

export const GAZE_TARGETS = [
	"camera",
	"user",
	"speaker",
	"thought",
	"screen",
	"left",
	"right",
	"none",
] as const;
export type GazeTarget = (typeof GAZE_TARGETS)[number];

export const GESTURE_IDS = [
	"nod",
	"head_tilt",
	"lean_in",
	"lean_back",
	"shrug",
	"wave",
	"point",
	"think_pose",
	"hand_to_chest",
	"brow_flash",
] as const;
export type GestureId = (typeof GESTURE_IDS)[number];

export type GesturePhase = "anticipation" | "stroke" | "hold" | "release";

/** Continuous affect. All components are clamped to -1..1 by the director. */
export interface EmotionState {
	readonly valence: number;
	readonly arousal: number;
	readonly affinity: number;
	readonly dominance: number;
}

export interface EmotionTarget {
	readonly id: EmotionId;
	readonly intensity: number;
}

export interface VisemeEvent {
	readonly atMs: number;
	readonly viseme: Viseme;
	readonly weight?: number;
}

export interface WordTiming {
	readonly text: string;
	readonly startMs: number;
	readonly endMs: number;
	readonly emphasis?: number;
	/** Relative pitch movement, typically -1..1. */
	readonly pitch?: number;
}

export interface TimeRange {
	readonly startMs: number;
	readonly endMs: number;
}

/**
 * One spoken utterance. `visemes` are optional: hosts may provide phoneme-level
 * timing, an audio envelope, both, or neither (the director then falls back to
 * a deterministic text estimate).
 */
export interface SpeechTimeline {
	readonly text?: string;
	readonly startMs: number;
	readonly durationMs: number;
	readonly visemes?: readonly VisemeEvent[];
	readonly words?: readonly WordTiming[];
	readonly pauses?: readonly TimeRange[];
	readonly sentenceEnds?: readonly number[];
	readonly audioEnvelope?: readonly number[];
	readonly envelopeStepMs?: number;
}

export interface GestureRequest {
	readonly id: GestureId;
	readonly intensity?: number;
	readonly params?: Readonly<Record<string, number>>;
}

export interface PerformanceIntent {
	readonly emotion?: Partial<EmotionState>;
	readonly target?: EmotionTarget;
	readonly gaze?: GazeTarget;
	readonly speech?: SpeechTimeline;
	readonly gesture?: GestureRequest;
	readonly energy?: number;
}

export interface ExpressionFrame {
	readonly target: EmotionId;
	readonly intensity: number;
	readonly weights: Readonly<Record<EmotionId, number>>;
	readonly micro: {
		readonly brow: number;
		readonly cheek: number;
		readonly eyeSquint: number;
		readonly mouthAsymmetry: number;
	};
}

export interface GazeFrame {
	readonly target: GazeTarget;
	/** Normalized eye offset, -1..1. */
	readonly eyeX: number;
	readonly eyeY: number;
	/** Head/neck rotation in degrees, already spring-damped. */
	readonly headYaw: number;
	readonly headPitch: number;
	readonly headRoll: number;
	readonly neckYaw: number;
	readonly neckPitch: number;
	/** Eyelid openness, 0 = closed, 1 = open. */
	readonly blink: number;
}

export interface BodyFrame {
	/** Breath phase value, -1..1. */
	readonly breath: number;
	readonly swayX: number;
	readonly swayY: number;
	readonly lean: number;
	readonly shoulderL: number;
	readonly shoulderR: number;
	readonly chest: number;
}

export interface SpeechFrame {
	readonly active: boolean;
	readonly timeMs: number;
	readonly progress: number;
	readonly viseme: Viseme;
	readonly visemeWeights: Readonly<Record<Viseme, number>>;
	readonly mouthOpen: number;
	readonly mouthForm: number;
	readonly jaw: number;
	readonly emphasis: number;
	readonly pause: boolean;
	readonly sentenceEnd: boolean;
}

export interface GestureFrame {
	readonly id: GestureId;
	readonly phase: GesturePhase;
	readonly progress: number;
	readonly weight: number;
	readonly params: Readonly<Record<string, number>>;
}

export interface PerformanceFrame {
	readonly timeMs: number;
	readonly deltaMs: number;
	readonly expression: ExpressionFrame;
	readonly gaze: GazeFrame;
	readonly body: BodyFrame;
	readonly mouth: SpeechFrame;
	readonly gesture: GestureFrame | null;
}

export interface PerformanceState {
	readonly speaking: boolean;
	readonly emotion: EmotionState;
	readonly gaze: GazeTarget;
	readonly frame: PerformanceFrame;
}

export interface PerformanceDirectorOptions {
	/** Injectable clock in milliseconds; defaults to a monotonic-ish Date.now. */
	readonly now?: () => number;
	/** Deterministic seed for blink/saccade/idle jitter. */
	readonly seed?: number;
	readonly emotion?: Partial<EmotionState>;
	readonly gaze?: GazeTarget;
}

export interface PerformanceDirectorLike {
	speak(timeline: SpeechTimeline): void;
	stopSpeaking(): void;
	setEmotion(patch: Partial<EmotionState>): void;
	setGaze(target: GazeTarget): void;
	requestGesture(request: GestureRequest): boolean;
	tick(deltaMs?: number): PerformanceFrame;
	snapshot(): PerformanceState;
}

/** Renderer capability/calibration data. One profile per model. */
export interface RendererProfile {
	readonly id: string;
	readonly kind: "live2d" | "vrm";
	/** Semantic channel -> renderer parameter name. */
	readonly parameterMap?: Readonly<Record<string, string>>;
	readonly ranges?: Readonly<Record<string, { readonly min: number; readonly max: number }>>;
	readonly restPose?: Readonly<Record<string, number>>;
	readonly expressionMap?: Partial<Record<EmotionId, string>>;
	readonly visemeMap?: Partial<Record<Viseme, readonly string[]>>;
	readonly boneMap?: Readonly<Record<string, string>>;
	readonly mirror?: boolean;
}

export interface Live2DChannelValues {
	readonly parameters: Readonly<Record<string, number>>;
}

export interface VRMBoneRotation {
	/** Euler angles in degrees. */
	readonly x: number;
	readonly y: number;
	readonly z: number;
}

export interface VRMChannelValues {
	readonly expressions: Readonly<Record<string, number>>;
	readonly visemes: Readonly<Record<Viseme, number>>;
	readonly bones: Readonly<Record<string, VRMBoneRotation>>;
	readonly lookAt: { readonly x: number; readonly y: number; readonly z: number } | null;
}

export const DEFAULT_EMOTION: EmotionState = {
	valence: 0,
	arousal: 0,
	affinity: 0,
	dominance: 0,
};

export const NEUTRAL_VISEME_WEIGHTS: Readonly<Record<Viseme, number>> = {
	sil: 1,
	aa: 0,
	ih: 0,
	ou: 0,
	ee: 0,
	oh: 0,
};

export function clamp(value: number, min: number, max: number): number {
	if (!Number.isFinite(value)) return min;
	return value < min ? min : value > max ? max : value;
}

export function clamp01(value: number): number {
	return clamp(value, 0, 1);
}
