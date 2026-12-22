/**
 * Structural contract between voice-realtime and stream-persona.
 *
 * The bridge is Host glue, not a plugin: it accepts the live voice runtime and
 * the stream director's status/grant callbacks, then exposes the `VoiceAdapter`
 * shape stream-persona already consumes. No plugin imports another plugin at
 * runtime, and no tool/event input can grant permission.
 */

export type VoiceState = "idle" | "listening" | "thinking" | "speaking";

export type StreamStatus = "idle" | "live" | "paused" | "stopped" | "safe_mode";

export type StreamGrantName = "avatar-control" | "voice-output" | "external.send";

export type VoicePermissionName = "microphone" | "audio-device" | "external-send";

export interface VoiceStateSnapshot {
	readonly state: VoiceState;
	readonly turnId: number;
	readonly activeTurnId: number | null;
	readonly lastError?: string | null;
}

export interface VoiceErrorLike {
	readonly code?: string;
	readonly message?: string;
	readonly missing?: readonly string[];
}

export interface VoiceOperationLike<T extends object = Record<never, never>> {
	readonly ok: boolean;
	readonly state?: VoiceStateSnapshot;
	readonly error?: VoiceErrorLike;
	readonly turnId?: number;
	readonly timeline?: unknown;
	readonly chunks?: number;
	readonly bytes?: number;
}

/**
 * Structural subset of `VoiceRealtimeRuntime`. Keeping this local avoids a
 * plugin-to-plugin source dependency; the real runtime satisfies it.
 */
export interface VoiceRuntimeLike {
	getState(): VoiceStateSnapshot;
	beginResponse(): Promise<VoiceOperationLike<{ turnId: number }>>;
	speak(
		text: string,
		env?: { signal?: AbortSignal; timeline?: unknown },
	): Promise<VoiceOperationLike<{ timeline: unknown; chunks?: number; bytes?: number }>>;
	cancel(): Promise<VoiceOperationLike<{ cancelled: boolean }>>;
	bargeIn?(): Promise<VoiceOperationLike<{ interrupted: boolean; turnId: number }>>;
}

export interface StreamStatusSnapshot {
	readonly status: StreamStatus;
}

export interface VoiceStreamBridgeOptions {
	/** Live voice runtime; its own grants are still enforced by voice-realtime. */
	readonly runtime: VoiceRuntimeLike;
	/** Current stream director status. */
	readonly getStreamStatus: () => StreamStatusSnapshot;
	/** Host-owned stream grant lookup; missing/false fails closed. */
	readonly hasStreamGrant: (grant: StreamGrantName) => boolean;
	/** Optional voice grant snapshot used for a fast preflight only. */
	readonly getVoicePermissions?: () => Partial<Record<VoicePermissionName, boolean>>;
	/** Receives the voice timeline for companion performance/lip-sync. */
	readonly onTimeline?: (timeline: unknown) => void;
	readonly onStateChange?: (snapshot: BridgeStatus) => void;
}

export interface BridgeSpeakInput {
	readonly text: string;
	readonly tone?: string;
}

export type BridgeSkipReason =
	| "empty_text"
	| "stream_not_live"
	| "host_grant_required"
	| "voice_busy"
	| "invalid_adapter";

export interface BridgeSpeakSuccess {
	readonly ok: true;
	readonly state: VoiceStateSnapshot | null;
	readonly timeline?: unknown;
	readonly chunks?: number;
	readonly bytes?: number;
}

export interface BridgeSpeakFailure {
	readonly ok: false;
	readonly skipped?: BridgeSkipReason;
	readonly error?: VoiceErrorLike;
	readonly state: VoiceStateSnapshot | null;
	readonly missing?: readonly string[];
}

export type BridgeSpeakResult = BridgeSpeakSuccess | BridgeSpeakFailure;

export interface BridgeStopResult {
	readonly ok: boolean;
	readonly cancelled: boolean;
	readonly state: VoiceStateSnapshot | null;
	readonly error?: VoiceErrorLike;
}

export interface BridgeStatus {
	readonly streamStatus: StreamStatus;
	readonly voiceState: VoiceState | null;
	readonly activeTurnId: number | null;
	readonly lastError: string | null;
	readonly speakGranted: boolean;
	readonly voiceAudioDeviceGranted: boolean | null;
	readonly busy: boolean;
	readonly canSpeak: boolean;
}

export interface VoiceStreamBridge {
	/** Matches stream-persona's `VoiceAdapter.speak`. */
	speak(input: BridgeSpeakInput): Promise<BridgeSpeakResult>;
	/** Matches stream-persona's optional `VoiceAdapter.stop`. */
	stop(): Promise<BridgeStopResult>;
	/** Cancel voice output when the stream leaves live, pauses, or enters safe mode. */
	syncStream(status?: StreamStatus): Promise<BridgeStopResult>;
	bargeIn?(): Promise<BridgeStopResult>;
	getStatus(): BridgeStatus;
}
