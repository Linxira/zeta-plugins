import { describe, expect, test } from "bun:test";
import {
	createInitialVoiceState,
	transitionVoiceState,
	type VoiceSessionState,
} from "../src/session.ts";

function mustTransition(state: VoiceSessionState, event: Parameters<typeof transitionVoiceState>[1]) {
	const result = transitionVoiceState(state, event);
	if (!result.ok) throw new Error(`transition failed: ${result.reason}`);
	return result;
}

function toListening(): VoiceSessionState {
	return mustTransition(createInitialVoiceState(), { type: "start_listening" }).state;
}

function toThinking(): VoiceSessionState {
	return mustTransition(toListening(), { type: "transcript_final", text: "hello" }).state;
}

function toSpeaking(): VoiceSessionState {
	return mustTransition(toThinking(), { type: "response_ready" }).state;
}

describe("voice session reducer", () => {
	test("runs the happy path idle -> listening -> thinking -> speaking -> idle", () => {
		const initial = createInitialVoiceState();
		expect(initial).toEqual({
			state: "idle",
			turnId: 0,
			activeTurnId: null,
			lastTranscript: null,
			lastError: null,
			interruptedTurnId: null,
			bargeInCount: 0,
			cancelCount: 0,
		});

		const started = mustTransition(initial, { type: "start_listening" });
		expect(started.state).toMatchObject({
			state: "listening",
			turnId: 1,
			activeTurnId: 1,
			lastTranscript: null,
		});
		expect(started.effects).toEqual(["start-capture"]);

		const partial = mustTransition(started.state, { type: "transcript_partial", text: "hel" });
		expect(partial.state.state).toBe("listening");
		expect(partial.state.lastTranscript).toBe("hel");
		expect(partial.effects).toEqual([]);

		const thinking = mustTransition(partial.state, { type: "transcript_final", text: "hello" });
		expect(thinking.state.state).toBe("thinking");
		expect(thinking.state.lastTranscript).toBe("hello");
		expect(thinking.effects).toEqual(["stop-capture"]);

		const speaking = mustTransition(thinking.state, { type: "response_ready" });
		expect(speaking.state.state).toBe("speaking");
		expect(speaking.state.activeTurnId).toBe(1);

		const finished = mustTransition(speaking.state, { type: "speech_finished" });
		expect(finished.state).toMatchObject({ state: "idle", activeTurnId: null, turnId: 1 });
	});

	test("begin_response starts a Host-directed thinking turn", () => {
		const idle = createInitialVoiceState();
		const begun = mustTransition(idle, { type: "begin_response" });
		expect(begun.state).toMatchObject({
			state: "thinking",
			turnId: 1,
			activeTurnId: 1,
			lastTranscript: null,
		});
		expect(begun.effects).toEqual([]);

		const idempotent = mustTransition(begun.state, { type: "begin_response" });
		expect(idempotent.state).toBe(begun.state);
		expect(idempotent.effects).toEqual([]);

		const listening = toListening();
		const fromListening = mustTransition(listening, { type: "begin_response" });
		expect(fromListening.state.state).toBe("thinking");
		expect(fromListening.state.activeTurnId).toBe(listening.activeTurnId);
		expect(fromListening.effects).toEqual(["stop-capture"]);

		const speaking = toSpeaking();
		expect(transitionVoiceState(speaking, { type: "begin_response" }).ok).toBe(false);
	});

	test("supports utterance_end followed by a final transcript while thinking", () => {
		const listening = toListening();
		const ended = mustTransition(listening, { type: "utterance_end" });
		expect(ended.state.state).toBe("thinking");
		expect(ended.effects).toEqual(["stop-capture"]);

		const final = mustTransition(ended.state, { type: "transcript_final", text: "hello" });
		expect(final.state.state).toBe("thinking");
		expect(final.state.lastTranscript).toBe("hello");
		expect(final.effects).toEqual([]);
	});

	test("rejects invalid transitions without mutating state", () => {
		const idle = createInitialVoiceState();
		const rejected = transitionVoiceState(idle, { type: "response_ready" });
		expect(rejected.ok).toBe(false);
		expect(rejected.state).toBe(idle);
		expect(rejected.effects).toEqual([]);

		const listening = toListening();
		expect(transitionVoiceState(listening, { type: "start_listening" }).ok).toBe(false);
		expect(transitionVoiceState(listening, { type: "response_ready" }).ok).toBe(false);
		expect(transitionVoiceState(listening, { type: "barge_in" }).ok).toBe(false);
		expect(transitionVoiceState(listening, { type: "speech_finished" }).ok).toBe(false);

		const thinking = toThinking();
		const partial = transitionVoiceState(thinking, { type: "transcript_partial", text: "x" });
		expect(partial.ok).toBe(false);
		expect(partial.state).toBe(thinking);
		expect(transitionVoiceState(thinking, { type: "start_listening" }).ok).toBe(false);

		const idleCancel = transitionVoiceState(idle, { type: "cancel" });
		expect(idleCancel.ok).toBe(false);
		expect(idleCancel.state).toBe(idle);
	});

	test("barge_in from speaking starts a fresh listening turn and cancels speech", () => {
		const speaking = toSpeaking();
		const barge = mustTransition(speaking, { type: "barge_in" });
		expect(barge.state).toMatchObject({
			state: "listening",
			turnId: 2,
			activeTurnId: 2,
			interruptedTurnId: 1,
			bargeInCount: 1,
			lastTranscript: null,
		});
		expect(barge.effects).toEqual(["cancel-speech", "stop-playback", "start-capture"]);
		expect(speaking.state).toBe("speaking");
		expect(speaking.activeTurnId).toBe(1);
	});

	test("barge_in from thinking cancels pending work without stopping playback", () => {
		const thinking = toThinking();
		const barge = mustTransition(thinking, { type: "barge_in" });
		expect(barge.state).toMatchObject({
			state: "listening",
			turnId: 2,
			activeTurnId: 2,
			interruptedTurnId: 1,
			bargeInCount: 1,
		});
		expect(barge.effects).toEqual(["cancel-thinking", "start-capture"]);
	});

	test("cancel returns to idle from every active state with the matching effects", () => {
		const cases: Array<[VoiceSessionState, string[]]> = [
			[toListening(), ["stop-capture"]],
			[toThinking(), ["cancel-thinking"]],
			[toSpeaking(), ["cancel-speech", "stop-playback"]],
		];
		for (const [state, expectedEffects] of cases) {
			const previousTurnId = state.turnId;
			const cancelled = mustTransition(state, { type: "cancel" });
			expect(cancelled.state).toMatchObject({
				state: "idle",
				activeTurnId: null,
				cancelCount: 1,
				turnId: previousTurnId + 1,
				lastError: null,
			});
			expect(cancelled.effects).toEqual(expectedEffects);
		}
	});

	test("error transitions to idle with lastError and interruption effects", () => {
		const speaking = toSpeaking();
		const failed = mustTransition(speaking, { type: "error", message: "adapter failed" });
		expect(failed.state).toMatchObject({
			state: "idle",
			activeTurnId: null,
			lastError: "adapter failed",
			turnId: 2,
		});
		expect(failed.effects).toEqual(["cancel-speech", "stop-playback"]);

		const idle = createInitialVoiceState();
		const idleError = mustTransition(idle, { type: "error", message: "oops" });
		expect(idleError.state).toMatchObject({ state: "idle", lastError: "oops", turnId: 0 });
		expect(idleError.effects).toEqual([]);
	});
});
