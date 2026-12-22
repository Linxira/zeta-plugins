import { describe, expect, test } from "bun:test";
import type { HostGrantInput } from "../src/permissions.ts";
import type {
	HostRoleResolver,
	SpeechRoleBinding,
	SpeechRoleName,
	VoiceCaptureHandle,
	VoiceHostAdapter,
} from "../src/types.ts";
import { VoiceRealtimeRuntime } from "../src/runtime.ts";
import { createMockAdapter, deferred, externalRoles, localRoles, waitFor } from "./support/helpers.ts";

interface RuntimeSetup {
	adapter?: VoiceHostAdapter;
	grants?: HostGrantInput;
	roles?: Partial<Record<SpeechRoleName, SpeechRoleBinding | undefined>>;
	resolveRole?: HostRoleResolver;
	now?: () => number;
}

function createRuntime(options: RuntimeSetup = {}) {
	let adapter = options.adapter;
	let grants: HostGrantInput = options.grants ?? ["microphone", "audio-device", "external-send"];
	const roles = options.roles ?? localRoles;
	const resolver = options.resolveRole ?? ((role: SpeechRoleName) => roles[role]);
	const runtime = new VoiceRealtimeRuntime({
		getAdapter: () => adapter,
		getGrants: () => grants,
		resolveRole: resolver,
		now: options.now ?? (() => 1000),
	});
	return {
		runtime,
		setAdapter(next: VoiceHostAdapter | undefined) {
			adapter = next;
		},
		setGrants(next: HostGrantInput) {
			grants = next;
		},
	};
}

async function enterThinking(runtime: VoiceRealtimeRuntime): Promise<void> {
	const listening = await runtime.startListening();
	if (!listening.ok) throw new Error(`startListening failed: ${listening.error.message}`);
	const ingest = await runtime.ingestTranscript("hello", { final: true });
	if (!ingest.ok) throw new Error(`ingestTranscript failed: ${ingest.error.message}`);
}

describe("startListening / permission gating", () => {
	test("denies microphone capture without the explicit Host grant", async () => {
		const { adapter, calls } = createMockAdapter();
		const { runtime } = createRuntime({ adapter, grants: ["audio-device", "external-send"] });
		const result = await runtime.startListening();
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error.code).toBe("permission_denied");
			expect(result.error.permission).toBe("microphone");
			expect(result.error.missing).toEqual(["microphone"]);
		}
		expect(result.state.state).toBe("idle");
		expect(calls.startCapture).toHaveLength(0);
	});

	test("reports adapter_unavailable when the Host adapter cannot capture", async () => {
		const { runtime } = createRuntime({ grants: ["microphone"] });
		const missing = await runtime.startListening();
		expect(missing.ok).toBe(false);
		if (!missing.ok) expect(missing.error.code).toBe("adapter_unavailable");
		expect(missing.state.state).toBe("idle");

		const minimal: VoiceHostAdapter = {
			synthesize() {
				return [];
			},
			transcribe() {
				return "ok";
			},
		};
		const partial = createRuntime({ adapter: minimal, grants: ["microphone"] });
		const unsupported = await partial.runtime.startListening();
		expect(unsupported.ok).toBe(false);
		if (!unsupported.ok) expect(unsupported.error.code).toBe("adapter_unavailable");
	});

	test("starts listening and cancel stops the capture handle", async () => {
		const { adapter, calls } = createMockAdapter();
		const { runtime } = createRuntime({ adapter, grants: ["microphone"] });
		const result = await runtime.startListening();
		expect(result.ok).toBe(true);
		if (!result.ok) throw new Error(result.error.message);
		expect(result.turnId).toBe(1);
		expect(result.state.state).toBe("listening");
		expect(result.state.activeTurnId).toBe(1);
		expect(calls.startCapture).toHaveLength(1);
		expect(calls.startCapture[0]?.turnId).toBe(1);
		expect(calls.startCapture[0]?.signal.aborted).toBe(false);

		const cancel = await runtime.cancel();
		expect(cancel.ok).toBe(true);
		if (!cancel.ok) throw new Error(cancel.error.message);
		expect(cancel.cancelled).toBe(true);
		expect(cancel.effects).toEqual(["stop-capture"]);
		expect(cancel.state.state).toBe("idle");
		expect(cancel.state.activeTurnId).toBeNull();
		expect(calls.startCapture[0]?.signal.aborted).toBe(true);
		expect(calls.stopHandleCalls).toBe(1);
		expect(calls.stopCapture).toBe(0);
	});

	test("falls back to adapter.stopCapture when capture returns no handle", async () => {
		const { adapter, calls } = createMockAdapter({ returnHandle: false });
		const { runtime } = createRuntime({ adapter, grants: ["microphone"] });
		expect((await runtime.startListening()).ok).toBe(true);
		expect((await runtime.cancel()).ok).toBe(true);
		expect(calls.stopCapture).toBe(1);
		expect(calls.stopHandleCalls).toBe(0);
	});

	test("recovers to idle when startCapture fails", async () => {
		const { adapter } = createMockAdapter({
			startCapture: async () => {
				throw new Error("device denied");
			},
		});
		const { runtime } = createRuntime({ adapter, grants: ["microphone"] });
		const result = await runtime.startListening();
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error.code).toBe("adapter_error");
			expect(result.error.message).toContain("device denied");
		}
		expect(result.state.state).toBe("idle");
		expect(result.state.lastError).toContain("device denied");
	});

	test("cancel during a pending startCapture aborts and stops the late handle", async () => {
		const captureGate = deferred<VoiceCaptureHandle>();
		let handleStops = 0;
		const { adapter, calls } = createMockAdapter({ startCapture: () => captureGate.promise });
		const { runtime } = createRuntime({ adapter, grants: ["microphone"] });
		const startPromise = runtime.startListening();
		await waitFor(() => calls.startCapture.length === 1);
		const cancel = await runtime.cancel();
		expect(cancel.ok).toBe(true);
		expect(cancel.state.state).toBe("idle");
		expect(calls.stopCapture).toBe(1);

		captureGate.resolve({
			stop: () => {
				handleStops += 1;
			},
		});
		const started = await startPromise;
		expect(started.ok).toBe(false);
		if (!started.ok) expect(started.error.code).toBe("cancelled");
		expect(started.state.state).toBe("idle");
		expect(handleStops).toBe(1);
	});
});

describe("transcript flow", () => {
	test("ingests partial and final transcripts and rejects malformed ones", async () => {
		const { adapter, calls } = createMockAdapter();
		const { runtime } = createRuntime({ adapter, grants: ["microphone"] });

		const idle = await runtime.ingestTranscript("hello");
		expect(idle.ok).toBe(false);
		if (!idle.ok) expect(idle.error.code).toBe("invalid_state");

		expect((await runtime.startListening()).ok).toBe(true);
		const partial = await runtime.ingestTranscript("hel", { final: false });
		expect(partial.ok).toBe(true);
		if (!partial.ok) throw new Error(partial.error.message);
		expect(partial.transcript).toEqual({ text: "hel", final: false });
		expect(partial.state.state).toBe("listening");
		expect(partial.state.lastTranscript).toBe("hel");

		const malformed = await runtime.ingestTranscript({ text: "x", confidence: 2 });
		expect(malformed.ok).toBe(false);
		if (!malformed.ok) expect(malformed.error.code).toBe("malformed_transcript");
		expect(malformed.state.state).toBe("listening");

		const final = await runtime.ingestTranscript("  hello   world ");
		expect(final.ok).toBe(true);
		if (!final.ok) throw new Error(final.error.message);
		expect(final.transcript).toEqual({ text: "hello world", final: true });
		expect(final.state.state).toBe("thinking");
		expect(final.state.lastTranscript).toBe("hello world");
		expect(calls.stopHandleCalls).toBe(1);

		const updated = await runtime.ingestTranscript("  updated ");
		expect(updated.ok).toBe(true);
		if (!updated.ok) throw new Error(updated.error.message);
		expect(updated.state.state).toBe("thinking");
		expect(updated.state.lastTranscript).toBe("updated");

		const latePartial = await runtime.ingestTranscript("more", { final: false });
		expect(latePartial.ok).toBe(false);
		if (!latePartial.ok) expect(latePartial.error.code).toBe("invalid_state");
	});
});

describe("transcription", () => {
	test("requires grants before calling the adapter and transcribes captured audio", async () => {
		const { adapter, calls } = createMockAdapter({
			transcribe: () => ({ text: "  hello there ", confidence: 0.9 }),
		});
		const { runtime, setGrants } = createRuntime({ adapter, roles: externalRoles, grants: ["microphone"] });
		expect((await runtime.startListening()).ok).toBe(true);

		setGrants([]);
		const deniedMicrophone = await runtime.transcribe("AQIDBA==");
		expect(deniedMicrophone.ok).toBe(false);
		if (!deniedMicrophone.ok) {
			expect(deniedMicrophone.error.code).toBe("permission_denied");
			expect(deniedMicrophone.error.missing).toEqual(["microphone"]);
		}
		expect(deniedMicrophone.state.state).toBe("listening");
		expect(calls.transcribe).toHaveLength(0);

		setGrants(["microphone"]);
		const deniedExternal = await runtime.transcribe("AQIDBA==");
		expect(deniedExternal.ok).toBe(false);
		if (!deniedExternal.ok) {
			expect(deniedExternal.error.code).toBe("permission_denied");
			expect(deniedExternal.error.missing).toEqual(["external-send"]);
		}
		expect(deniedExternal.state.state).toBe("listening");
		expect(calls.transcribe).toHaveLength(0);

		setGrants(["microphone", "external-send"]);
		const result = await runtime.transcribe("AQIDBA==");
		expect(result.ok).toBe(true);
		if (!result.ok) throw new Error(result.error.message);
		expect(result.transcript).toEqual({ text: "hello there", final: true, confidence: 0.9 });
		expect(result.state.state).toBe("thinking");
		expect(result.state.lastTranscript).toBe("hello there");
		expect(calls.transcribe).toHaveLength(1);
		const call = calls.transcribe[0]!;
		expect(call.plan.selector).toBe("@dictation");
		expect(call.plan.external).toBe(true);
		expect(call.plan.capture).toBe("microphone");
		expect(call.plan.requiredPermissions).toEqual(["microphone", "external-send"]);
		expect(call.plan.audio.byteLength).toBe(4);
		expect(call.turnId).toBe(1);
		expect(call.signal.aborted).toBe(false);
		expect(calls.stopHandleCalls).toBe(1);
	});

	test("local dictation works for provided audio without microphone grant", async () => {
		const { adapter, calls } = createMockAdapter();
		const { runtime, setGrants } = createRuntime({ adapter, grants: ["microphone"] });
		await enterThinking(runtime);
		setGrants([]);
		const result = await runtime.transcribe("AQIDBA==");
		expect(result.ok).toBe(true);
		if (!result.ok) throw new Error(result.error.message);
		expect(result.transcript).toEqual({ text: "hello world", final: true });
		expect(result.state.state).toBe("thinking");
		expect(calls.transcribe[0]?.plan.capture).toBe("provided");
		expect(calls.transcribe[0]?.plan.requiredPermissions).toEqual([]);
	});

	test("rejects malformed audio and malformed adapter transcripts", async () => {
		const { adapter, calls } = createMockAdapter();
		const { runtime } = createRuntime({ adapter, grants: ["microphone"] });
		expect((await runtime.startListening()).ok).toBe(true);

		const badBase64 = await runtime.transcribe("not base64!");
		expect(badBase64.ok).toBe(false);
		if (!badBase64.ok) expect(badBase64.error.code).toBe("malformed_audio_chunk");
		expect(badBase64.state.state).toBe("listening");
		expect(calls.transcribe).toHaveLength(0);

		const oddPcm = await runtime.transcribe(new Uint8Array([1, 2, 3]));
		expect(oddPcm.ok).toBe(false);
		if (!oddPcm.ok) expect(oddPcm.error.code).toBe("malformed_audio_chunk");
		expect(calls.transcribe).toHaveLength(0);

		const badTranscriptAdapter = createMockAdapter({
			transcribe: () => ({ text: "x", confidence: 5 }),
		});
		const second = createRuntime({ adapter: badTranscriptAdapter.adapter, grants: ["microphone"] });
		expect((await second.runtime.startListening()).ok).toBe(true);
		const malformed = await second.runtime.transcribe("AQIDBA==");
		expect(malformed.ok).toBe(false);
		if (!malformed.ok) expect(malformed.error.code).toBe("malformed_transcript");
		expect(malformed.state.state).toBe("idle");
		expect(malformed.state.lastError).toBeTruthy();
		expect(badTranscriptAdapter.calls.transcribe).toHaveLength(1);
		expect(badTranscriptAdapter.calls.stopHandleCalls).toBe(1);
	});

	test("reports role_unavailable without leaving listening", async () => {
		const { adapter, calls } = createMockAdapter();
		const { runtime } = createRuntime({
			adapter,
			grants: ["microphone"],
			resolveRole: () => undefined,
		});
		expect((await runtime.startListening()).ok).toBe(true);
		const result = await runtime.transcribe("AQIDBA==");
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error.code).toBe("role_unavailable");
			expect(result.error.role).toBe("dictation");
		}
		expect(result.state.state).toBe("listening");
		expect(calls.transcribe).toHaveLength(0);
	});

	test("aborts both adapter failures and barge-in during pending transcription", async () => {
		const transcribeGate = deferred<{ text: string; final: boolean }>();
		const { adapter, calls } = createMockAdapter({ transcribe: () => transcribeGate.promise });
		const { runtime } = createRuntime({ adapter, grants: ["microphone"] });
		expect((await runtime.startListening()).ok).toBe(true);
		const transcribePromise = runtime.transcribe("AQIDBA==");
		await waitFor(() => calls.transcribe.length === 1);

		const barge = await runtime.bargeIn();
		expect(barge.ok).toBe(true);
		if (!barge.ok) throw new Error(barge.error.message);
		expect(barge.interrupted).toBe(true);
		expect(barge.turnId).toBe(2);
		expect(barge.interruptedTurnId).toBe(1);
		expect(barge.state.state).toBe("listening");
		expect(calls.transcribe[0]?.signal.aborted).toBe(true);
		expect(calls.startCapture).toHaveLength(2);
		expect(calls.startCapture[1]?.turnId).toBe(2);

		transcribeGate.resolve({ text: "late result", final: true });
		const result = await transcribePromise;
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.code).toBe("interrupted");
		expect(result.state.state).toBe("listening");
		expect(result.state.lastTranscript).toBeNull();
		expect(runtime.getState().state).toBe("listening");
		expect((await runtime.cancel()).ok).toBe(true);
	});
});

describe("speaking", () => {
	test("beginResponse starts a Host-directed thinking turn before speak", async () => {
		const { adapter } = createMockAdapter();
		const { runtime } = createRuntime({ adapter, grants: ["audio-device"] });

		const idleSpeak = await runtime.speak("hello");
		expect(idleSpeak.ok).toBe(false);

		const begun = await runtime.beginResponse();
		expect(begun.ok).toBe(true);
		if (!begun.ok) throw new Error(begun.error.message);
		expect(begun.state.state).toBe("thinking");
		expect(begun.turnId).toBe(1);

		const again = await runtime.beginResponse();
		expect(again.ok).toBe(true);
		if (again.ok) expect(again.turnId).toBe(1);

		const spoken = await runtime.speak("stream line");
		expect(spoken.ok).toBe(true);
		if (!spoken.ok) throw new Error(spoken.error.message);
		expect(spoken.state.state).toBe("idle");
		expect(spoken.timeline.text).toBe("stream line");
	});

	test("requires thinking state and plans/synthesizes/plays normalized chunks", async () => {
		const { adapter, calls } = createMockAdapter();
		const { runtime, setGrants } = createRuntime({ adapter, grants: ["microphone"] });

		const idleSpeak = await runtime.speak("hi");
		expect(idleSpeak.ok).toBe(false);
		if (!idleSpeak.ok) expect(idleSpeak.error.code).toBe("invalid_state");

		await enterThinking(runtime);
		setGrants(["audio-device"]);
		const result = await runtime.speak("  hello   voice ");
		expect(result.ok).toBe(true);
		if (!result.ok) throw new Error(result.error.message);
		expect(result.chunks).toBe(1);
		expect(result.bytes).toBe(4);
		expect(result.state.state).toBe("idle");
		expect(result.timeline).toMatchObject({ text: "hello voice", startMs: 0, durationMs: 550 });
		expect(result.timeline.visemes).toHaveLength(10);
		expect(calls.synthesize).toHaveLength(1);
		const call = calls.synthesize[0]!;
		expect(call.plan).toMatchObject({
			kind: "tts",
			role: "speech",
			selector: "@speech",
			provider: "local",
			model: "phonon-test",
			external: false,
			text: "hello voice",
			format: "pcm16",
			sampleRate: 24000,
			requiredPermissions: ["audio-device"],
		});
		expect(call.turnId).toBe(1);
		expect(call.signal.aborted).toBe(false);
		expect(calls.play).toHaveLength(1);
		expect(calls.play[0]).toMatchObject({
			data: "AQIDBA==",
			byteLength: 4,
			format: "pcm16",
			sampleRate: 24000,
			channels: 1,
			sequence: 0,
			final: false,
		});
	});

	test("includes a supplied RuntimeEnv.timeline and falls back to text estimation", async () => {
		const { adapter } = createMockAdapter();
		const { runtime } = createRuntime({ adapter, grants: ["microphone", "audio-device"] });

		await enterThinking(runtime);
		const supplied = await runtime.speak("hello", {
			timeline: { startMs: 100, durationMs: 1200, visemes: [{ atMs: 5000, viseme: "aa" }] },
		});
		expect(supplied.ok).toBe(true);
		if (!supplied.ok) throw new Error(supplied.error.message);
		expect(supplied.timeline).toMatchObject({
			text: "hello",
			startMs: 100,
			durationMs: 1200,
			visemes: [{ atMs: 1300, viseme: "aa" }],
		});

		await enterThinking(runtime);
		const malformed = await runtime.speak("hello world", { timeline: "not a timeline" });
		expect(malformed.ok).toBe(true);
		if (!malformed.ok) throw new Error(malformed.error.message);
		expect(malformed.timeline).toMatchObject({ text: "hello world", startMs: 0, durationMs: 550 });

		await enterThinking(runtime);
		const fast = await runtime.speak("hello world", { speed: 2 });
		expect(fast.ok).toBe(true);
		if (!fast.ok) throw new Error(fast.error.message);
		expect(fast.timeline.durationMs).toBe(300);
	});

	test("denies speaking without audio-device or external-send grants", async () => {
		const { adapter, calls } = createMockAdapter();
		const { runtime, setGrants } = createRuntime({
			adapter,
			roles: externalRoles,
			grants: ["microphone"],
		});
		await enterThinking(runtime);
		setGrants(["microphone"]);
		const deniedAudio = await runtime.speak("hello");
		expect(deniedAudio.ok).toBe(false);
		if (!deniedAudio.ok) {
			expect(deniedAudio.error.code).toBe("permission_denied");
			expect(deniedAudio.error.missing).toEqual(["audio-device", "external-send"]);
		}
		expect(deniedAudio.state.state).toBe("thinking");
		expect(calls.synthesize).toHaveLength(0);

		setGrants(["audio-device"]);
		const deniedExternal = await runtime.speak("hello");
		expect(deniedExternal.ok).toBe(false);
		if (!deniedExternal.ok) {
			expect(deniedExternal.error.code).toBe("permission_denied");
			expect(deniedExternal.error.missing).toEqual(["external-send"]);
		}
		expect(deniedExternal.state.state).toBe("thinking");
		expect(calls.synthesize).toHaveLength(0);

		setGrants(["audio-device", "external-send"]);
		const allowed = await runtime.speak("hello");
		expect(allowed.ok).toBe(true);
		if (!allowed.ok) throw new Error(allowed.error.message);
		expect(allowed.state.state).toBe("idle");
		expect(calls.synthesize[0]?.plan.requiredPermissions).toEqual(["audio-device", "external-send"]);
		expect(calls.synthesize[0]?.plan.external).toBe(true);
	});

	test("aborts the turn on malformed TTS chunks", async () => {
		const { adapter, calls } = createMockAdapter({
			synthesize: () => [{ data: "AQIDBA==" }, { data: "not base64!" }],
		});
		const { runtime, setGrants } = createRuntime({ adapter, grants: ["microphone"] });
		await enterThinking(runtime);
		setGrants(["audio-device"]);
		const result = await runtime.speak("hello");
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.code).toBe("malformed_audio_chunk");
		expect(result.state.state).toBe("idle");
		expect(result.state.lastError).toBeTruthy();
		expect(calls.play).toHaveLength(1);
		expect(calls.stopPlayback).toBe(1);
	});

	test("aborts on unsupported chunk formats, adapter throws and empty sources", async () => {
		const unsupported = createMockAdapter({
			synthesize: () => [{ data: "AQIDBA==", format: "flac" }],
		});
		const first = createRuntime({ adapter: unsupported.adapter, grants: ["microphone"] });
		await enterThinking(first.runtime);
		first.setGrants(["audio-device"]);
		const badFormat = await first.runtime.speak("hello");
		expect(badFormat.ok).toBe(false);
		if (!badFormat.ok) expect(badFormat.error.code).toBe("unsupported_audio_format");
		expect(badFormat.state.state).toBe("idle");
		expect(unsupported.calls.play).toHaveLength(0);
		expect(unsupported.calls.stopPlayback).toBe(1);

		const throwing = createMockAdapter({
			synthesize: () => {
				throw new Error("tts offline");
			},
		});
		const second = createRuntime({ adapter: throwing.adapter, grants: ["microphone"] });
		await enterThinking(second.runtime);
		second.setGrants(["audio-device"]);
		const failed = await second.runtime.speak("hello");
		expect(failed.ok).toBe(false);
		if (!failed.ok) {
			expect(failed.error.code).toBe("adapter_error");
			expect(failed.error.message).toContain("tts offline");
		}
		expect(failed.state.state).toBe("idle");

		const empty = createMockAdapter({ synthesize: () => undefined });
		const third = createRuntime({ adapter: empty.adapter, grants: ["microphone"] });
		await enterThinking(third.runtime);
		third.setGrants(["audio-device"]);
		const noAudio = await third.runtime.speak("hello");
		expect(noAudio.ok).toBe(false);
		if (!noAudio.ok) expect(noAudio.error.code).toBe("malformed_audio_chunk");
		expect(noAudio.state.state).toBe("idle");
	});

	test("barge-in interrupts streaming speech, stops playback and starts a new listening turn", async () => {
		const gate = deferred<void>();
		const firstPlay = deferred<void>();
		const { adapter, calls } = createMockAdapter({
			synthesize: async function* () {
				yield { data: "AQIDBA==" };
				await gate.promise;
				yield { data: "AQIDBA==" };
			},
			play: async () => {
				firstPlay.resolve();
			},
		});
		const { runtime } = createRuntime({ adapter, grants: ["microphone", "audio-device"] });
		await enterThinking(runtime);
		const speakPromise = runtime.speak("reply");
		await firstPlay.promise;

		const barge = await runtime.bargeIn();
		expect(barge.ok).toBe(true);
		if (!barge.ok) throw new Error(barge.error.message);
		expect(barge.interrupted).toBe(true);
		expect(barge.turnId).toBe(2);
		expect(barge.interruptedTurnId).toBe(1);
		expect(barge.state.state).toBe("listening");
		expect(barge.state.activeTurnId).toBe(2);
		expect(calls.stopPlayback).toBeGreaterThanOrEqual(1);
		expect(calls.synthesize[0]?.signal.aborted).toBe(true);
		expect(calls.startCapture).toHaveLength(2);
		expect(calls.startCapture[1]?.turnId).toBe(2);

		const speak = await speakPromise;
		expect(speak.ok).toBe(false);
		if (!speak.ok) expect(speak.error.code).toBe("interrupted");
		expect(speak.state.state).toBe("listening");
		expect(calls.play).toHaveLength(1);

		gate.resolve();
		await runtime.cancel();
	});

	test("barge-in without microphone grant still stops speech but returns to idle with a warning", async () => {
		const gate = deferred<void>();
		const firstPlay = deferred<void>();
		const { adapter, calls } = createMockAdapter({
			synthesize: async function* () {
				yield { data: "AQIDBA==" };
				await gate.promise;
				yield { data: "AQIDBA==" };
			},
			play: async () => {
				firstPlay.resolve();
			},
		});
		const { runtime, setGrants } = createRuntime({ adapter, grants: ["microphone", "audio-device"] });
		await enterThinking(runtime);
		const speakPromise = runtime.speak("reply");
		await firstPlay.promise;
		setGrants(["audio-device"]);

		const barge = await runtime.bargeIn();
		expect(barge.ok).toBe(true);
		if (!barge.ok) throw new Error(barge.error.message);
		expect(barge.interrupted).toBe(true);
		expect(barge.warning).toMatchObject({ code: "permission_denied", missing: ["microphone"] });
		expect(barge.state.state).toBe("idle");
		expect(calls.stopPlayback).toBeGreaterThanOrEqual(1);
		expect(calls.startCapture).toHaveLength(1);

		const speak = await speakPromise;
		expect(speak.ok).toBe(false);
		if (!speak.ok) expect(speak.error.code).toBe("interrupted");
		expect(speak.state.state).toBe("idle");
		gate.resolve();
	});

	test("cancel and external abort interrupt stuck speech playback", async () => {
		const gate = deferred<void>();
		const firstPlay = deferred<void>();
		const { adapter, calls } = createMockAdapter({
			synthesize: async function* () {
				yield { data: "AQIDBA==" };
				await gate.promise;
				yield { data: "AQIDBA==" };
			},
			play: async () => {
				firstPlay.resolve();
			},
		});
		const { runtime, setGrants } = createRuntime({ adapter, grants: ["microphone"] });
		await enterThinking(runtime);
		setGrants(["audio-device"]);
		const speakPromise = runtime.speak("first");
		await firstPlay.promise;
		const cancel = await runtime.cancel();
		expect(cancel.ok).toBe(true);
		if (!cancel.ok) throw new Error(cancel.error.message);
		expect(cancel.cancelled).toBe(true);
		expect(cancel.effects).toEqual(["cancel-speech", "stop-playback"]);
		expect(cancel.state.state).toBe("idle");
		expect(calls.synthesize[0]?.signal.aborted).toBe(true);
		expect(calls.stopPlayback).toBe(1);
		const speak = await speakPromise;
		expect(speak.ok).toBe(false);
		if (!speak.ok) expect(speak.error.code).toBe("cancelled");
		expect(speak.state.state).toBe("idle");
		expect(calls.play).toHaveLength(1);
		const idleCancel = await runtime.cancel();
		expect(idleCancel.ok).toBe(true);
		if (idleCancel.ok) {
			expect(idleCancel.cancelled).toBe(false);
			expect(idleCancel.effects).toEqual([]);
		}
		gate.resolve();

		const secondGate = deferred<void>();
		const secondPlay = deferred<void>();
		const second = createMockAdapter({
			synthesize: async function* () {
				yield { data: "AQIDBA==" };
				await secondGate.promise;
				yield { data: "AQIDBA==" };
			},
			play: async () => {
				secondPlay.resolve();
			},
		});
		const third = createRuntime({
			adapter: second.adapter,
			grants: ["microphone", "audio-device"],
		});
		await enterThinking(third.runtime);
		const external = new AbortController();
		const externalSpeak = third.runtime.speak("second", { signal: external.signal });
		await secondPlay.promise;
		external.abort();
		const aborted = await externalSpeak;
		expect(aborted.ok).toBe(false);
		if (!aborted.ok) expect(aborted.error.code).toBe("cancelled");
		expect(aborted.state.state).toBe("idle");
		expect(second.calls.stopPlayback).toBe(1);
		secondGate.resolve();
	});
});

describe("external send", () => {
	test("requires the explicit external-send grant and calls the adapter with normalized payloads", async () => {
		const { adapter, calls } = createMockAdapter();
		const { runtime, setGrants } = createRuntime({ adapter, grants: [] });
		const denied = await runtime.sendExternal({ text: "hi" });
		expect(denied.ok).toBe(false);
		if (!denied.ok) {
			expect(denied.error.code).toBe("permission_denied");
			expect(denied.error.missing).toEqual(["external-send"]);
		}
		expect(denied.state.state).toBe("idle");
		expect(calls.sendExternal).toHaveLength(0);

		setGrants(["external-send"]);
		const text = await runtime.sendExternal({
			text: "  hi   there ",
			destination: "  channel-1 ",
			metadata: { source: "voice" },
		});
		expect(text.ok).toBe(true);
		if (!text.ok) throw new Error(text.error.message);
		expect(text.kind).toBe("text");
		expect(text.destination).toBe("channel-1");
		expect(text.result).toEqual({ delivered: true, kind: "text" });
		expect(calls.sendExternal).toHaveLength(1);
		expect(calls.sendExternal[0]?.request).toEqual({
			kind: "text",
			text: "hi there",
			destination: "channel-1",
			metadata: { source: "voice" },
		});
		expect(calls.sendExternal[0]?.signal.aborted).toBe(false);

		const audio = await runtime.sendExternal({ audio: "AQIDBA==", destination: "channel-1" });
		expect(audio.ok).toBe(true);
		if (!audio.ok) throw new Error(audio.error.message);
		expect(audio.kind).toBe("audio");
		expect(calls.sendExternal[1]?.request).toMatchObject({
			kind: "audio",
			destination: "channel-1",
			audio: { data: "AQIDBA==", byteLength: 4 },
		});
	});

	test("validates external payloads and adapter availability", async () => {
		const { adapter, calls } = createMockAdapter();
		const { runtime } = createRuntime({ adapter, grants: ["external-send"] });

		const both = await runtime.sendExternal({ text: "hi", audio: "AQIDBA==" });
		expect(both.ok).toBe(false);
		if (!both.ok) expect(both.error.code).toBe("invalid_request");

		const none = await runtime.sendExternal({});
		expect(none.ok).toBe(false);
		if (!none.ok) expect(none.error.code).toBe("invalid_request");

		const mismatch = await runtime.sendExternal({ kind: "audio", text: "hi" });
		expect(mismatch.ok).toBe(false);
		if (!mismatch.ok) expect(mismatch.error.code).toBe("invalid_request");

		const empty = await runtime.sendExternal({ text: "   " });
		expect(empty.ok).toBe(false);
		if (!empty.ok) expect(empty.error.code).toBe("empty_text");

		const badAudio = await runtime.sendExternal({ audio: "not base64!" });
		expect(badAudio.ok).toBe(false);
		if (!badAudio.ok) expect(badAudio.error.code).toBe("malformed_audio_chunk");

		const badMetadata = await runtime.sendExternal({ text: "hi", metadata: { nested: 1 } });
		expect(badMetadata.ok).toBe(false);
		if (!badMetadata.ok) expect(badMetadata.error.code).toBe("invalid_request");

		expect(calls.sendExternal).toHaveLength(0);

		const minimal: VoiceHostAdapter = {
			synthesize() {
				return [];
			},
			transcribe() {
				return "ok";
			},
		};
		const noAdapter = createRuntime({ adapter: minimal, grants: ["external-send"] });
		const unavailable = await noAdapter.runtime.sendExternal({ text: "hi" });
		expect(unavailable.ok).toBe(false);
		if (!unavailable.ok) expect(unavailable.error.code).toBe("adapter_unavailable");
	});
});

describe("status and grant expiry", () => {
	test("reports state, permissions, roles, adapter capabilities and derived capabilities without side effects", () => {
		const { adapter, calls } = createMockAdapter();
		const { runtime, setGrants } = createRuntime({ adapter, grants: [] });
		let status = runtime.getStatus();
		expect(status.state.state).toBe("idle");
		expect(status.permissions).toEqual({
			microphone: { granted: false, reason: "not_granted" },
			"audio-device": { granted: false, reason: "not_granted" },
			"external-send": { granted: false, reason: "not_granted" },
		});
		expect(status.roles.speech).toMatchObject({
			available: true,
			role: "speech",
			selector: "@speech",
			provider: "local",
			model: "phonon-test",
			external: false,
		});
		expect(status.roles.dictation).toMatchObject({
			available: true,
			role: "dictation",
			selector: "@dictation",
			provider: "local",
			model: "fluid-test",
			external: false,
		});
		expect(status.adapter).toMatchObject({
			available: true,
			name: "mock",
			capture: true,
			synthesize: true,
			play: true,
			transcribe: true,
			sendExternal: true,
		});
		expect(status.capabilities).toEqual({
			listen: false,
			speak: false,
			transcribe: false,
			sendExternal: false,
		});
		expect(calls.startCapture).toHaveLength(0);
		expect(calls.synthesize).toHaveLength(0);
		expect(calls.transcribe).toHaveLength(0);
		expect(calls.sendExternal).toHaveLength(0);

		setGrants(["microphone", "audio-device", "external-send"]);
		status = runtime.getStatus();
		expect(status.capabilities).toEqual({
			listen: true,
			speak: true,
			transcribe: true,
			sendExternal: true,
		});

		const external = createRuntime({ adapter, roles: externalRoles, grants: ["microphone", "audio-device"] });
		const externalStatus = external.runtime.getStatus();
		expect(externalStatus.roles.speech).toMatchObject({ available: true, external: true });
		expect(externalStatus.capabilities).toEqual({
			listen: true,
			speak: false,
			transcribe: false,
			sendExternal: false,
		});
		external.setGrants(["microphone", "audio-device", "external-send"]);
		expect(external.runtime.getStatus().capabilities).toEqual({
			listen: true,
			speak: true,
			transcribe: true,
			sendExternal: true,
		});

		const noRole = createRuntime({
			adapter,
			grants: ["microphone", "audio-device", "external-send"],
			resolveRole: () => undefined,
		});
		const noRoleStatus = noRole.runtime.getStatus();
		expect(noRoleStatus.roles.speech.available).toBe(false);
		expect(noRoleStatus.roles.speech.reason).toBeTruthy();
		expect(noRoleStatus.capabilities).toEqual({
			listen: true,
			speak: false,
			transcribe: false,
			sendExternal: true,
		});

		const noAdapter = createRuntime({
			grants: ["microphone", "audio-device", "external-send"],
		});
		const noAdapterStatus = noAdapter.runtime.getStatus();
		expect(noAdapterStatus.adapter).toEqual({
			available: false,
			name: null,
			capture: false,
			synthesize: false,
			play: false,
			transcribe: false,
			sendExternal: false,
		});
		expect(noAdapterStatus.capabilities).toEqual({
			listen: false,
			speak: false,
			transcribe: false,
			sendExternal: false,
		});
	});

	test("checks grant expiry on every operation using the injected clock", async () => {
		let clock = 1000;
		const { adapter, calls } = createMockAdapter();
		const { runtime } = createRuntime({
			adapter,
			grants: [{ permission: "microphone", expiresAt: 2000 }],
			now: () => clock,
		});
		expect((await runtime.startListening()).ok).toBe(true);
		expect((await runtime.cancel()).ok).toBe(true);
		clock = 2000;
		const expired = await runtime.startListening();
		expect(expired.ok).toBe(false);
		if (!expired.ok) {
			expect(expired.error.code).toBe("permission_denied");
			expect(expired.error.missing).toEqual(["microphone"]);
		}
		expect(expired.state.state).toBe("idle");
		expect(calls.startCapture).toHaveLength(1);
		expect(runtime.getStatus().permissions.microphone).toEqual({
			granted: false,
			reason: "expired",
			expiresAt: 2000,
		});
	});
});
