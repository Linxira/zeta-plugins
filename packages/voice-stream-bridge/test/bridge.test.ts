import { describe, expect, test } from "bun:test";
import { createVoiceStreamBridge } from "../src/bridge.ts";
import type {
	StreamGrantName,
	StreamStatus,
	VoiceOperationLike,
	VoiceRuntimeLike,
	VoiceStateSnapshot,
} from "../src/types.ts";

interface MockRuntime extends VoiceRuntimeLike {
	calls: {
		beginResponse: number;
		speak: string[];
		cancel: number;
		bargeIn: number;
	};
	setState(next: Partial<VoiceStateSnapshot>): void;
	failBegin(error?: string): void;
	failSpeak(error?: string): void;
}

function runtime(initial: Partial<VoiceStateSnapshot> = {}): MockRuntime {
	let state: VoiceStateSnapshot = {
		state: "idle",
		turnId: 0,
		activeTurnId: null,
		lastError: null,
		...initial,
	};
	let beginFailure: string | undefined;
	let speakFailure: string | undefined;
	const calls = { beginResponse: 0, speak: [] as string[], cancel: 0, bargeIn: 0 };

	const mock: MockRuntime = {
		calls,
		setState(next) {
			state = { ...state, ...next };
		},
		failBegin(error = "begin failed") {
			beginFailure = error;
		},
		failSpeak(error = "speak failed") {
			speakFailure = error;
		},
		getState() {
			return { ...state };
		},
		async beginResponse(): Promise<VoiceOperationLike<{ turnId: number }>> {
			calls.beginResponse += 1;
			if (beginFailure !== undefined) {
				return { ok: false, error: { code: "invalid_state", message: beginFailure }, state: { ...state } };
			}
			if (state.state === "thinking") return { ok: true, state: { ...state }, turnId: state.turnId };
			if (state.state === "speaking") {
				return { ok: false, error: { code: "invalid_state", message: "speaking" }, state: { ...state } };
			}
			state = {
				...state,
				state: "thinking",
				turnId: state.turnId + 1,
				activeTurnId: state.turnId + 1,
			};
			return { ok: true, state: { ...state }, turnId: state.turnId };
		},
		async speak(text: string): Promise<VoiceOperationLike<{ timeline: unknown; chunks: number; bytes: number }>> {
			calls.speak.push(text);
			if (speakFailure !== undefined) {
				state = { ...state, state: "idle", activeTurnId: null };
				return { ok: false, error: { code: "adapter_error", message: speakFailure }, state: { ...state } };
			}
			state = { ...state, state: "idle", activeTurnId: null };
			return {
				ok: true,
				state: { ...state },
				timeline: {
					text,
					startMs: 0,
					durationMs: 500,
					visemes: [{ atMs: 0, viseme: "aa" }],
				},
				chunks: 2,
				bytes: 8,
			};
		},
		async cancel(): Promise<VoiceOperationLike<{ cancelled: boolean }>> {
			calls.cancel += 1;
			state = { ...state, state: "idle", activeTurnId: null, turnId: state.turnId + 1 };
			return { ok: true, state: { ...state }, cancelled: true };
		},
		async bargeIn(): Promise<VoiceOperationLike<{ interrupted: boolean; turnId: number }>> {
			calls.bargeIn += 1;
			state = { ...state, state: "listening", turnId: state.turnId + 1, activeTurnId: state.turnId + 1 };
			return { ok: true, state: { ...state }, interrupted: true, turnId: state.turnId };
		},
	};
	return mock;
}

function setup(options: {
	status?: StreamStatus | (() => StreamStatus);
	grants?: Partial<Record<StreamGrantName, boolean>>;
	audio?: boolean | null;
} = {}) {
	const voice = runtime();
	const timelines: unknown[] = [];
	const states: unknown[] = [];
	const status = options.status ?? "live";
	const grants: Record<StreamGrantName, boolean> = {
		"avatar-control": true,
		"voice-output": true,
		"external.send": true,
		...(options.grants ?? {}),
	};
	const bridge = createVoiceStreamBridge({
		runtime: voice,
		getStreamStatus: () => ({ status: typeof status === "function" ? status() : status }),
		hasStreamGrant: (grant) => grants[grant] === true,
		...(options.audio === null
			? {}
			: {
					getVoicePermissions: () => ({ "audio-device": options.audio ?? true }),
				}),
		onTimeline: (timeline) => {
			timelines.push(timeline);
		},
		onStateChange: (snapshot) => {
			states.push(snapshot);
		},
	});
	return { bridge, voice, timelines, states, grants };
}

describe("voice-stream bridge authorization and state", () => {
	test("starts a voice response turn and forwards the timeline", async () => {
		const { bridge, voice, timelines } = setup();
		const result = await bridge.speak({ text: "  hello   stream  " });
		expect(result.ok).toBe(true);
		if (!result.ok) throw new Error(result.skipped ?? result.error?.message);
		expect(voice.calls.beginResponse).toBe(1);
		expect(voice.calls.speak).toEqual(["hello stream"]);
		expect(result.chunks).toBe(2);
		expect(result.bytes).toBe(8);
		expect(timelines).toHaveLength(1);
		expect(timelines[0]).toMatchObject({ text: "hello stream", durationMs: 500 });
		expect(bridge.getStatus()).toMatchObject({
			streamStatus: "live",
			voiceState: "idle",
			speakGranted: true,
			voiceAudioDeviceGranted: true,
			canSpeak: true,
			busy: false,
		});
	});

	test("refuses to speak unless the stream is live", async () => {
		for (const status of ["idle", "paused", "stopped", "safe_mode"] as const) {
			const { bridge, voice } = setup({ status });
			const result = await bridge.speak({ text: "hello" });
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.skipped).toBe("stream_not_live");
			expect(voice.calls.beginResponse).toBe(0);
			expect(voice.calls.speak).toHaveLength(0);
		}
	});

	test("fails closed without the stream voice-output grant", async () => {
		const { bridge, voice } = setup({ grants: { "voice-output": false } });
		const result = await bridge.speak({ text: "hello" });
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.skipped).toBe("host_grant_required");
		expect(voice.calls.beginResponse).toBe(0);
	});

	test("preflights an explicitly missing audio-device grant", async () => {
		const { bridge, voice } = setup({ audio: false });
		const result = await bridge.speak({ text: "hello" });
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.skipped).toBe("host_grant_required");
			expect(result.missing).toEqual(["audio-device"]);
		}
		expect(voice.calls.beginResponse).toBe(0);
	});

	test("returns structured errors for begin/speak failure", async () => {
		const begin = setup();
		begin.voice.failBegin("cannot begin");
		const beginResult = await begin.bridge.speak({ text: "hello" });
		expect(beginResult.ok).toBe(false);
		if (!beginResult.ok) expect(beginResult.error?.code).toBe("invalid_state");
		expect(begin.voice.calls.speak).toHaveLength(0);

		const speak = setup();
		speak.voice.failSpeak("synth failed");
		const speakResult = await speak.bridge.speak({ text: "hello" });
		expect(speakResult.ok).toBe(false);
		if (!speakResult.ok) expect(speakResult.error?.code).toBe("adapter_error");
	});

	test("rejects empty text and concurrent speech", async () => {
		const { bridge, voice } = setup();
		const empty = await bridge.speak({ text: "   " });
		expect(empty.ok).toBe(false);
		if (!empty.ok) expect(empty.skipped).toBe("empty_text");

		const first = bridge.speak({ text: "first" });
		const second = await bridge.speak({ text: "second" });
		expect(second.ok).toBe(false);
		if (!second.ok) expect(second.skipped).toBe("voice_busy");
		expect((await first).ok).toBe(true);
		expect(voice.calls.speak).toEqual(["first"]);
	});

	test("stops voice on pause/safe-mode/stopped and no-ops when idle", async () => {
		const { bridge, voice } = setup();
		voice.setState({ state: "speaking", activeTurnId: 3 });
		const paused = await bridge.syncStream("paused");
		expect(paused.ok).toBe(true);
		expect(paused.cancelled).toBe(true);
		expect(voice.calls.cancel).toBe(1);

		voice.setState({ state: "thinking", activeTurnId: 4 });
		await bridge.syncStream("safe_mode");
		expect(voice.calls.cancel).toBe(2);

		const idle = setup();
		const stopped = await idle.bridge.stop();
		expect(stopped.ok).toBe(true);
		expect(stopped.cancelled).toBe(false);
		expect(idle.voice.calls.cancel).toBe(0);
	});

	test("syncStream live reports status without cancelling", async () => {
		const { bridge } = setup();
		const result = await bridge.syncStream("live");
		expect(result.ok).toBe(true);
		expect(result.cancelled).toBe(false);
		expect(bridge.getStatus().streamStatus).toBe("live");
	});

	test("delegates barge-in and survives callback/runtime errors", async () => {
		const { bridge, voice } = setup();
		const barged = await bridge.bargeIn?.();
		expect(barged?.ok).toBe(true);
		expect(voice.calls.bargeIn).toBe(1);

		const broken = createVoiceStreamBridge({
			runtime: {
				getState() {
					throw new Error("state");
				},
				async beginResponse() {
					return { ok: false };
				},
				async speak() {
					return { ok: false };
				},
				async cancel() {
					return { ok: false };
				},
			},
			getStreamStatus: () => {
				throw new Error("status");
			},
			hasStreamGrant: () => {
				throw new Error("grant");
			},
		});
		const result = await broken.speak({ text: "hello" });
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.skipped).toBe("stream_not_live");
		expect(broken.getStatus().streamStatus).toBe("idle");
	});

	test("does not let a throwing timeline observer break success", async () => {
		const voice = runtime();
		const bridge = createVoiceStreamBridge({
			runtime: voice,
			getStreamStatus: () => ({ status: "live" }),
			hasStreamGrant: () => true,
			onTimeline: () => {
				throw new Error("observer");
			},
		});
		expect((await bridge.speak({ text: "hello" })).ok).toBe(true);
	});
});

describe("real voice-realtime handshake", () => {
	test("beginResponse -> speak reaches speaking and returns to idle", async () => {
		const { VoiceRealtimeRuntime } = await import("../../../plugins/voice-realtime/src/runtime.ts");
		const runtime = new VoiceRealtimeRuntime({
			getAdapter: () => ({
				synthesize() {
					return [new Uint8Array([1, 2, 3, 4])];
				},
				play() {},
			}),
			getGrants: () => ["audio-device"],
			resolveRole: role => ({
				role,
				selector: `@${role}`,
				provider: "local",
				model: "bridge-test",
				external: false,
			}),
		});
		const bridge = createVoiceStreamBridge({
			runtime,
			getStreamStatus: () => ({ status: "live" }),
			hasStreamGrant: grant => grant === "voice-output",
		});
		const result = await bridge.speak({ text: "real bridge line" });
		expect(result.ok).toBe(true);
		if (!result.ok) throw new Error(result.skipped ?? result.error?.message);
		expect(result.timeline).toMatchObject({ text: "real bridge line" });
		expect(result.state?.state).toBe("idle");
		expect(runtime.getState().state).toBe("idle");
	});
});
