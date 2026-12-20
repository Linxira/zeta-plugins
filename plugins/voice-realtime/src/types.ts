/**
 * Shared types and the Host adapter contract for the voice-realtime plugin.
 *
 * Nothing in this package touches audio devices, the network, or credentials:
 * every side effect goes through a `VoiceHostAdapter` supplied by the Host.
 */

export const VOICE_STATES = ["idle", "listening", "thinking", "speaking"] as const;
export type VoiceState = (typeof VOICE_STATES)[number];

export const VOICE_PERMISSIONS = ["microphone", "audio-device", "external-send"] as const;
export type VoicePermission = (typeof VOICE_PERMISSIONS)[number];

export const SPEECH_ROLES = ["speech", "dictation"] as const;
export type SpeechRoleName = (typeof SPEECH_ROLES)[number];

export const AUDIO_FORMATS = ["pcm16", "wav", "mp3", "opus", "webm"] as const;
export type AudioFormat = (typeof AUDIO_FORMATS)[number];

export interface VoiceError {
	code: string;
	message: string;
	permission?: VoicePermission;
	missing?: VoicePermission[];
	role?: SpeechRoleName;
	state?: VoiceState;
}

export interface SpeechRoleBinding {
	role: SpeechRoleName;
	/** Zeta model-role selector, e.g. "@speech" or "@dictation". */
	selector: string;
	provider: string;
	model: string;
	/** True when invoking the role leaves the Host; requires the external-send grant. */
	external: boolean;
}

export type HostRoleResolver = (role: SpeechRoleName) => SpeechRoleBinding | undefined | null;

export interface HostModelResolution {
	provider?: unknown;
	id?: unknown;
	model?: unknown;
	external?: unknown;
}

/** Structural subset of `ctx.models` the plugin uses to resolve Zeta model roles. */
export interface HostModelQuery {
	resolve(spec: string): HostModelResolution | undefined | null;
}

export interface NormalizedAudioChunk {
	/** Canonical padded base64 payload. */
	data: string;
	/** Decoded byte length. */
	byteLength: number;
	format: AudioFormat;
	sampleRate: number;
	channels: number;
	sequence: number;
	final: boolean;
	timestampMs?: number;
}

export interface NormalizedTranscript {
	/** Trimmed, whitespace-collapsed transcript text. */
	text: string;
	final: boolean;
	language?: string;
	/** 0..1 when supplied by the STT result. */
	confidence?: number;
	speaker?: string;
	timestampMs?: number;
}

export interface TtsPlanInput {
	text: string;
	voice?: string;
	format?: AudioFormat | string;
	sampleRate?: number;
	speed?: number;
	language?: string;
}

export interface TtsRequestPlan {
	kind: "tts";
	role: "speech";
	selector: string;
	provider: string;
	model: string;
	external: boolean;
	text: string;
	voice?: string;
	format: AudioFormat;
	sampleRate: number;
	speed?: number;
	language?: string;
	requiredPermissions: VoicePermission[];
}

export type SttCaptureSource = "microphone" | "provided";

export interface SttPlanInput {
	audio: unknown;
	capture?: SttCaptureSource;
	format?: AudioFormat | string;
	sampleRate?: number;
	channels?: number;
	language?: string;
	prompt?: string;
}

export interface SttRequestPlan {
	kind: "stt";
	role: "dictation";
	selector: string;
	provider: string;
	model: string;
	external: boolean;
	audio: NormalizedAudioChunk;
	capture: SttCaptureSource;
	language?: string;
	prompt?: string;
	requiredPermissions: VoicePermission[];
}

export interface ExternalSendRequestBase {
	destination?: string;
	metadata?: Record<string, string>;
}

export interface ExternalSendTextRequest extends ExternalSendRequestBase {
	kind: "text";
	text: string;
}

export interface ExternalSendAudioRequest extends ExternalSendRequestBase {
	kind: "audio";
	audio: NormalizedAudioChunk;
}

export type ExternalSendRequest = ExternalSendTextRequest | ExternalSendAudioRequest;

export interface VoiceCallOptions {
	/** Aborted on cancel, barge-in, or when the caller's tool signal aborts. */
	signal: AbortSignal;
	/** Monotonic session turn/generation id the call belongs to. */
	turnId: number;
}

export interface VoiceCaptureHandle {
	stop(): void | Promise<void>;
}

/**
 * Host-implemented adapter contract.
 *
 * Device capture/playback, speech synthesis/transcription and external delivery
 * live behind this interface. The plugin calls these methods only after the
 * matching Host grant checks pass.
 */
export interface VoiceHostAdapter {
	/** Optional diagnostics label surfaced by the status tool. */
	readonly name?: string;
	/** Optional role resolver; the plugin also resolves Zeta roles via `ctx.models`. */
	resolveRole?(role: SpeechRoleName): SpeechRoleBinding | undefined | null;
	/** Start microphone capture. Requires the microphone Host grant. */
	startCapture?(options: VoiceCallOptions): Promise<VoiceCaptureHandle | void> | VoiceCaptureHandle | void;
	stopCapture?(): Promise<void> | void;
	/**
	 * Synthesize speech for a TTS plan. May return an async iterable, a sync
	 * iterable, an array of raw chunks, a single raw chunk, or a Promise of one
	 * of those. Raw chunks are normalized by the plugin before playback.
	 */
	synthesize(plan: TtsRequestPlan, options: VoiceCallOptions): unknown;
	/** Play one normalized audio chunk. Requires the audio-device Host grant. */
	play?(chunk: NormalizedAudioChunk, options: VoiceCallOptions): Promise<void> | void;
	stopPlayback?(): Promise<void> | void;
	/** Transcribe one normalized audio chunk. Requires the dictation role and grants. */
	transcribe(plan: SttRequestPlan, options: VoiceCallOptions): unknown;
	/** Optional external delivery (voice channel, webhook, ...). Requires external-send. */
	sendExternal?(request: ExternalSendRequest, options: VoiceCallOptions): unknown;
}
