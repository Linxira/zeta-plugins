import { VOICE_STATES, type VoiceState } from "./types.ts";

export interface VoiceSessionState {
	state: VoiceState;
	/** Monotonic generation/turn id; increments on every new turn and interruption/cancel. */
	turnId: number;
	/** Active turn id, or null while idle. */
	activeTurnId: number | null;
	lastTranscript: string | null;
	lastError: string | null;
	/** Turn interrupted by the most recent barge-in, if any. */
	interruptedTurnId: number | null;
	bargeInCount: number;
	cancelCount: number;
}

export type VoiceEffect = "start-capture" | "stop-capture" | "stop-playback" | "cancel-speech" | "cancel-thinking";

export type VoiceStateEvent =
	| { type: "start_listening" }
	| { type: "begin_response" }
	| { type: "transcript_partial"; text: string }
	| { type: "utterance_end" }
	| { type: "transcript_final"; text: string }
	| { type: "response_ready" }
	| { type: "speech_finished" }
	| { type: "barge_in" }
	| { type: "cancel"; reason?: string }
	| { type: "error"; message: string };

export interface VoiceTransitionResult {
	ok: boolean;
	state: VoiceSessionState;
	effects: VoiceEffect[];
	reason?: string;
}

export function createInitialVoiceState(): VoiceSessionState {
	return {
		state: "idle",
		turnId: 0,
		activeTurnId: null,
		lastTranscript: null,
		lastError: null,
		interruptedTurnId: null,
		bargeInCount: 0,
		cancelCount: 0,
	};
}

export function isVoiceState(value: unknown): value is VoiceState {
	return typeof value === "string" && (VOICE_STATES as readonly string[]).includes(value);
}

function rejected(state: VoiceSessionState, reason: string): VoiceTransitionResult {
	return { ok: false, state, effects: [], reason };
}

function accepted(state: VoiceSessionState, effects: VoiceEffect[] = []): VoiceTransitionResult {
	return { ok: true, state, effects };
}

function interruptionEffects(state: VoiceState): VoiceEffect[] {
	if (state === "listening") return ["stop-capture"];
	if (state === "thinking") return ["cancel-thinking"];
	return ["cancel-speech", "stop-playback"];
}

/**
 * Pure voice session reducer.
 *
 * `idle -> listening -> thinking -> speaking -> idle` with two interruption
 * paths: `barge_in` (speaking/thinking -> listening with a fresh turn id) and
 * `cancel` (any non-idle -> idle). The `turnId` is a generation token: every
 * new turn, barge-in, cancel and error increments it so late results can be
 * discarded by the runtime. Invalid transitions leave the state untouched and
 * return the same state object.
 */
export function transitionVoiceState(state: VoiceSessionState, event: VoiceStateEvent): VoiceTransitionResult {
	switch (event.type) {
		case "start_listening": {
			if (state.state !== "idle") return rejected(state, `cannot start listening while ${state.state}`);
			const turnId = state.turnId + 1;
			return accepted(
				{
					...state,
					state: "listening",
					turnId,
					activeTurnId: turnId,
					lastTranscript: null,
					lastError: null,
				},
				["start-capture"],
			);
		}
		case "begin_response": {
			if (state.state === "thinking") return accepted(state);
			if (state.state === "idle") {
				const turnId = state.turnId + 1;
				return accepted(
					{
						...state,
						state: "thinking",
						turnId,
						activeTurnId: turnId,
						lastTranscript: null,
						lastError: null,
					},
					[],
				);
			}
			if (state.state === "listening") {
				return accepted(
					{ ...state, state: "thinking", lastError: null },
					["stop-capture"],
				);
			}
			return rejected(state, `cannot begin a response while ${state.state}`);
		}
		case "transcript_partial": {
			if (state.state !== "listening") return rejected(state, `partial transcript ignored while ${state.state}`);
			return accepted({ ...state, lastTranscript: event.text });
		}
		case "utterance_end": {
			if (state.state !== "listening") return rejected(state, `cannot end utterance while ${state.state}`);
			return accepted({ ...state, state: "thinking", lastError: null }, ["stop-capture"]);
		}
		case "transcript_final": {
			if (state.state !== "listening" && state.state !== "thinking") {
				return rejected(state, `final transcript ignored while ${state.state}`);
			}
			if (state.state === "listening") {
				return accepted(
					{ ...state, state: "thinking", lastTranscript: event.text, lastError: null },
					["stop-capture"],
				);
			}
			return accepted({ ...state, lastTranscript: event.text, lastError: null });
		}
		case "response_ready": {
			if (state.state !== "thinking") return rejected(state, `cannot start speaking while ${state.state}`);
			return accepted({ ...state, state: "speaking", lastError: null });
		}
		case "speech_finished": {
			if (state.state !== "speaking") return rejected(state, `speech_finished ignored while ${state.state}`);
			return accepted({ ...state, state: "idle", activeTurnId: null });
		}
		case "barge_in": {
			if (state.state !== "speaking" && state.state !== "thinking") {
				return rejected(state, `cannot barge in while ${state.state}`);
			}
			const previousTurnId = state.activeTurnId ?? state.turnId;
			const turnId = state.turnId + 1;
			const effects: VoiceEffect[] =
				state.state === "speaking"
					? ["cancel-speech", "stop-playback", "start-capture"]
					: ["cancel-thinking", "start-capture"];
			return accepted(
				{
					...state,
					state: "listening",
					turnId,
					activeTurnId: turnId,
					lastTranscript: null,
					lastError: null,
					interruptedTurnId: previousTurnId,
					bargeInCount: state.bargeInCount + 1,
				},
				effects,
			);
		}
		case "cancel": {
			if (state.state === "idle") return rejected(state, "already idle");
			return accepted(
				{
					...state,
					state: "idle",
					turnId: state.turnId + 1,
					activeTurnId: null,
					lastError: null,
					cancelCount: state.cancelCount + 1,
				},
				interruptionEffects(state.state),
			);
		}
		case "error": {
			const message = event.message || "unknown error";
			if (state.state === "idle") {
				return accepted({ ...state, lastError: message });
			}
			return accepted(
				{
					...state,
					state: "idle",
					turnId: state.turnId + 1,
					activeTurnId: null,
					lastError: message,
				},
				interruptionEffects(state.state),
			);
		}
		default:
			return rejected(state, "unknown event");
	}
}
