import {
	type AudioFormat,
	type ExternalSendRequest,
	type HostRoleResolver,
	type NormalizedAudioChunk,
	type NormalizedTranscript,
	type SpeechRoleName,
	type SttCaptureSource,
	type VoiceCallOptions,
	type VoiceCaptureHandle,
	type VoiceError,
	type VoiceHostAdapter,
	type VoicePermission,
} from "./types.ts";
import {
	HostGrantGate,
	type HostGrantInput,
	type PermissionStatus,
} from "./permissions.ts";
import {
	cleanVoiceText,
	isVoiceNormalizationError,
	normalizeAudioChunk,
	normalizeTranscript,
	VoiceNormalizationError,
} from "./normalize.ts";
import {
	planSttRequest,
	planTtsRequest,
	resolveSpeechRole,
	type RoleResolution,
} from "./planning.ts";
import {
	createInitialVoiceState,
	transitionVoiceState,
	type VoiceEffect,
	type VoiceSessionState,
} from "./session.ts";
import {
	MIN_ESTIMATED_DURATION_MS,
	type SpeechTimeline,
	buildSpeechTimeline,
} from "./timeline.ts";

export interface RuntimeEnv {
	/** Caller abort signal (for example the extension tool call signal). */
	signal?: AbortSignal;
	roleResolver?: HostRoleResolver;
	format?: AudioFormat | string;
	sampleRate?: number;
	channels?: number;
	language?: string;
	voice?: string;
	speed?: number;
	prompt?: string;
	/**
	 * Optional pre-computed speech timeline (normalized like timeline tool
	 * input). When omitted or invalid, `speak` builds a deterministic estimate
	 * from the spoken text.
	 */
	timeline?: unknown;
}

export interface IngestTranscriptOptions {
	final?: boolean;
	language?: string;
}

export interface VoiceRealtimeRuntimeOptions {
	getAdapter?: () => VoiceHostAdapter | undefined;
	getGrants?: () => HostGrantInput;
	resolveRole?: HostRoleResolver;
	now?: () => number;
}

export interface VoiceWarning {
	code: string;
	message: string;
	missing?: VoicePermission[];
}

export type VoiceOperationResult<T extends object = Record<never, never>> =
	| ({ ok: true; state: VoiceSessionState } & T)
	| { ok: false; error: VoiceError; state: VoiceSessionState };

export type StartListeningResult = VoiceOperationResult<{ turnId: number }>;
export type BeginResponseResult = VoiceOperationResult<{ turnId: number }>;
export type IngestTranscriptResult = VoiceOperationResult<{ transcript: NormalizedTranscript }>;
export type TranscribeResult = VoiceOperationResult<{ transcript: NormalizedTranscript }>;
export type SpeakResult = VoiceOperationResult<{
	chunks: number;
	bytes: number;
	timeline: SpeechTimeline;
}>;
export type BargeInResult = VoiceOperationResult<{
	interrupted: boolean;
	turnId: number;
	interruptedTurnId: number | null;
	warning?: VoiceWarning;
}>;
export type CancelResult = VoiceOperationResult<{ cancelled: boolean; effects: VoiceEffect[] }>;
export type SendExternalResult = VoiceOperationResult<{
	kind: "text" | "audio";
	destination: string | null;
	result: unknown;
}>;

export interface ExternalSendInput {
	kind?: "text" | "audio";
	text?: unknown;
	audio?: unknown;
	destination?: unknown;
	metadata?: unknown;
}

export interface RoleStatus {
	available: boolean;
	role: SpeechRoleName;
	selector: string;
	provider?: string;
	model?: string;
	external?: boolean;
	reason?: string;
}

export interface AdapterStatus {
	available: boolean;
	name: string | null;
	capture: boolean;
	synthesize: boolean;
	play: boolean;
	transcribe: boolean;
	sendExternal: boolean;
}

export interface VoiceCapabilities {
	listen: boolean;
	speak: boolean;
	transcribe: boolean;
	sendExternal: boolean;
}

export interface VoiceStatus {
	state: VoiceSessionState;
	permissions: Record<VoicePermission, PermissionStatus>;
	adapter: AdapterStatus;
	roles: { speech: RoleStatus; dictation: RoleStatus };
	capabilities: VoiceCapabilities;
}

interface SpeechOperation {
	turnId: number;
	controller: AbortController;
}

interface ThinkingOperation {
	turnId: number;
	controller: AbortController;
}

interface CaptureRecord {
	turnId: number;
	controller: AbortController;
	handle?: VoiceCaptureHandle;
}

class OperationAborted extends Error {
	constructor() {
		super("operation aborted");
		this.name = "OperationAborted";
	}
}

function fail(error: VoiceError, state: VoiceSessionState): { ok: false; error: VoiceError; state: VoiceSessionState } {
	return { ok: false, error, state };
}

function toVoiceError(error: unknown): VoiceError {
	if (isVoiceNormalizationError(error)) return { code: error.code, message: error.message };
	if (error instanceof OperationAborted) return { code: "cancelled", message: "Operation cancelled" };
	if (error instanceof Error) return { code: "adapter_error", message: error.message || error.name };
	return { code: "adapter_error", message: String(error) };
}

function raceWithSignal<T>(work: T | Promise<T>, signal: AbortSignal): Promise<T> {
	const { promise, resolve, reject } = Promise.withResolvers<T>();
	if (signal.aborted) {
		reject(new OperationAborted());
		return promise;
	}
	let settled = false;
	const onAbort = () => {
		if (settled) return;
		settled = true;
		reject(new OperationAborted());
	};
	signal.addEventListener("abort", onAbort, { once: true });
	Promise.resolve(work).then(
		value => {
			if (settled) return;
			settled = true;
			signal.removeEventListener("abort", onAbort);
			resolve(value);
		},
		error => {
			if (settled) return;
			settled = true;
			signal.removeEventListener("abort", onAbort);
			reject(error);
		},
	);
	return promise;
}

function isBinary(value: unknown): value is ArrayBuffer | ArrayBufferView {
	return value instanceof ArrayBuffer || ArrayBuffer.isView(value);
}

function singleValueIterator(value: unknown): AsyncIterator<unknown> {
	let done = false;
	return {
		next: async () => {
			if (done) return { done: true, value: undefined };
			done = true;
			return { done: false, value };
		},
	};
}

/**
 * Adapt the adapter's `synthesize` return value into an async iterator without
 * assuming a single container shape. Malformed shapes still flow through
 * `normalizeAudioChunk`, which rejects them.
 */
function toAsyncIterator(source: unknown): AsyncIterator<unknown> {
	if (source === null || source === undefined) {
		throw new VoiceNormalizationError("malformed_audio_chunk", "TTS adapter returned no audio");
	}
	if (typeof source === "string" || isBinary(source)) return singleValueIterator(source);
	if (Array.isArray(source)) {
		let index = 0;
		return {
			next: async () => {
				if (index >= source.length) return { done: true, value: undefined };
				const value = source[index];
				index += 1;
				return { done: false, value };
			},
		};
	}
	if (typeof source === "object") {
		const candidate = source as {
			[Symbol.asyncIterator]?: unknown;
			[Symbol.iterator]?: unknown;
		};
		const asyncFactory = candidate[Symbol.asyncIterator];
		if (typeof asyncFactory === "function") {
			const iterator = asyncFactory.call(source) as AsyncIterator<unknown>;
			if (iterator && typeof iterator.next === "function") return iterator;
		}
		const syncFactory = candidate[Symbol.iterator];
		if (typeof syncFactory === "function") {
			const iterator = syncFactory.call(source) as Iterator<unknown>;
			if (iterator && typeof iterator.next === "function") {
				return {
					next: async () => {
						const step = iterator.next();
						return { done: Boolean(step.done), value: step.value };
					},
					return: async () => {
						if (typeof iterator.return === "function") {
							const step = iterator.return();
							return { done: Boolean(step.done), value: step.value };
						}
						return { done: true, value: undefined };
					},
				};
			}
		}
		return singleValueIterator(source);
	}
	return singleValueIterator(source);
}

function normalizeOptionalString(
	value: unknown,
	field: string,
): { ok: true; value?: string } | { ok: false; error: VoiceError } {
	if (value === undefined || value === null) return { ok: true };
	if (typeof value !== "string") {
		return { ok: false, error: { code: "invalid_request", message: `${field} must be a string` } };
	}
	const trimmed = value.trim();
	if (!trimmed) {
		return { ok: false, error: { code: "invalid_request", message: `${field} must not be empty` } };
	}
	return { ok: true, value: trimmed };
}

function normalizeMetadata(
	value: unknown,
): { ok: true; metadata?: Record<string, string> } | { ok: false; error: VoiceError } {
	if (value === undefined || value === null) return { ok: true };
	if (typeof value !== "object" || Array.isArray(value)) {
		return { ok: false, error: { code: "invalid_request", message: "metadata must be an object of string values" } };
	}
	const output: Record<string, string> = {};
	for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
		if (typeof entry !== "string") {
			return { ok: false, error: { code: "invalid_request", message: `metadata.${key} must be a string` } };
		}
		output[key] = entry;
	}
	return { ok: true, metadata: Object.keys(output).length > 0 ? output : undefined };
}

function timelineFor(text: string, env: RuntimeEnv, speed: number | undefined): SpeechTimeline {
	const supplied = env.timeline;
	if (supplied !== null && typeof supplied === "object" && !Array.isArray(supplied)) {
		const built = buildSpeechTimeline({ text, ...(supplied as Record<string, unknown>) });
		if (built.ok) return built.timeline;
	}
	const derived = buildSpeechTimeline({ text, speed });
	return derived.ok ? derived.timeline : { text, startMs: 0, durationMs: MIN_ESTIMATED_DURATION_MS };
}

function roleStatus(role: SpeechRoleName, resolution: RoleResolution): RoleStatus {
	if (resolution.available) {
		return {
			available: true,
			role,
			selector: resolution.binding.selector,
			provider: resolution.binding.provider,
			model: resolution.binding.model,
			external: resolution.binding.external,
		};
	}
	return { available: false, role, selector: resolution.selector, reason: resolution.reason };
}

/**
 * Pure-ish voice runtime: owns the session state machine and drives the
 * Host-provided adapter. It has no ambient I/O; permissions come from the
 * Host's grant source on every operation and are checked before any adapter
 * call. Cancellation is enforced through generation checks plus AbortSignals
 * and races against adapter promises so a stuck adapter cannot ignore cancel.
 */
export class VoiceRealtimeRuntime {
	private state: VoiceSessionState = createInitialVoiceState();
	private capture: CaptureRecord | undefined;
	private speech: SpeechOperation | undefined;
	private thinking: ThinkingOperation | undefined;
	private readonly getAdapter: () => VoiceHostAdapter | undefined;
	private readonly getGrants: () => HostGrantInput;
	private readonly defaultResolver: HostRoleResolver | undefined;
	private readonly clock: () => number;

	constructor(options: VoiceRealtimeRuntimeOptions = {}) {
		this.getAdapter = options.getAdapter ?? (() => undefined);
		this.getGrants = options.getGrants ?? (() => undefined);
		this.defaultResolver = options.resolveRole;
		this.clock = options.now ?? (() => Date.now());
	}

	getState(): VoiceSessionState {
		return { ...this.state };
	}

	private snapshot(): VoiceSessionState {
		return { ...this.state };
	}

	private gate(): HostGrantGate {
		return new HostGrantGate(this.getGrants(), { now: this.clock });
	}

	private permissionError(gate: HostGrantGate, required: readonly VoicePermission[]): VoiceError | undefined {
		const missing = gate.missing(required);
		if (missing.length === 0) return undefined;
		const detail = missing.map(permission => `${permission} (${gate.status(permission).reason})`).join(", ");
		return {
			code: "permission_denied",
			message: `Missing Host grant(s): ${detail}`,
			missing,
			permission: missing[0],
		};
	}

	private resolverFor(env: RuntimeEnv, adapter: VoiceHostAdapter | undefined): HostRoleResolver | undefined {
		if (env.roleResolver) return env.roleResolver;
		if (this.defaultResolver) return this.defaultResolver;
		if (adapter && typeof adapter.resolveRole === "function") {
			return (role: SpeechRoleName) => adapter.resolveRole?.(role);
		}
		return undefined;
	}

	private async contain(fn: () => unknown): Promise<void> {
		try {
			await fn();
		} catch {
			// Stop hooks are best-effort; a Host stop failure must not break cancel/barge-in.
		}
	}

	private abortSpeech(reason: string): void {
		const operation = this.speech;
		this.speech = undefined;
		if (operation && !operation.controller.signal.aborted) operation.controller.abort(reason);
	}

	private abortThinking(reason: string): void {
		const operation = this.thinking;
		this.thinking = undefined;
		if (operation && !operation.controller.signal.aborted) operation.controller.abort(reason);
	}

	private async stopCapture(adapter: VoiceHostAdapter | undefined, reason: string): Promise<void> {
		const record = this.capture;
		if (!record) return;
		this.capture = undefined;
		if (!record.controller.signal.aborted) record.controller.abort(reason);
		await this.contain(() => {
			if (record.handle && typeof record.handle.stop === "function") return record.handle.stop();
			if (adapter && typeof adapter.stopCapture === "function") return adapter.stopCapture();
			return undefined;
		});
	}

	private async applyEffects(
		effects: readonly VoiceEffect[],
		adapter: VoiceHostAdapter | undefined,
		reason: string,
	): Promise<void> {
		for (const effect of effects) {
			switch (effect) {
				case "cancel-speech":
					this.abortSpeech(reason);
					break;
				case "cancel-thinking":
					this.abortThinking(reason);
					break;
				case "stop-capture":
					await this.stopCapture(adapter, reason);
					break;
				case "stop-playback":
					await this.contain(() => adapter?.stopPlayback?.());
					break;
				case "start-capture":
					// Handled by startListening/bargeIn after their permission checks.
					break;
			}
		}
	}

	private linkExternalAbort(external: AbortSignal | undefined, controller: AbortController): () => void {
		if (!external) return () => {};
		if (external.aborted) {
			if (!controller.signal.aborted) controller.abort("cancel");
			return () => {};
		}
		const onAbort = () => {
			if (!controller.signal.aborted) controller.abort("cancel");
		};
		external.addEventListener("abort", onAbort, { once: true });
		return () => external.removeEventListener("abort", onAbort);
	}

	private async beginCapture(
		adapter: VoiceHostAdapter,
		turnId: number,
	): Promise<{ ok: true } | { ok: false; error: VoiceError }> {
		const controller = new AbortController();
		const record: CaptureRecord = { turnId, controller };
		this.capture = record;
		let handle: VoiceCaptureHandle | void;
		try {
			handle = await adapter.startCapture?.({ signal: controller.signal, turnId });
		} catch (error) {
			if (this.capture === record) this.capture = undefined;
			if (this.state.activeTurnId === turnId && this.state.state === "listening") {
				const message = `startCapture failed: ${error instanceof Error && error.message ? error.message : String(error)}`;
				const transition = transitionVoiceState(this.state, { type: "error", message });
				this.state = transition.state;
				await this.applyEffects(transition.effects, adapter, "error");
				return { ok: false, error: { code: "adapter_error", message } };
			}
			return { ok: false, error: { code: "cancelled", message: "Capture was cancelled" } };
		}
		if (controller.signal.aborted || this.state.activeTurnId !== turnId || this.state.state !== "listening") {
			if (this.capture === record) this.capture = undefined;
			if (handle && typeof handle.stop === "function") {
				await this.contain(() => handle.stop());
			}
			return { ok: false, error: { code: "cancelled", message: "Capture was cancelled" } };
		}
		if (handle && typeof handle === "object") record.handle = handle;
		return { ok: true };
	}

	private isActiveTurn(turnId: number, state?: VoiceSessionState["state"]): boolean {
		return this.state.activeTurnId === turnId && (state === undefined || this.state.state === state);
	}

	private async failActiveTurn(
		turnId: number,
		adapter: VoiceHostAdapter | undefined,
		message: string,
	): Promise<void> {
		if (this.state.activeTurnId !== turnId || this.state.state === "idle") return;
		const transition = transitionVoiceState(this.state, { type: "error", message });
		this.state = transition.state;
		await this.applyEffects(transition.effects, adapter, "error");
	}

	private async settleAborted(
		turnId: number,
		adapter: VoiceHostAdapter | undefined,
	): Promise<"cancelled" | "interrupted"> {
		const interrupted = this.state.interruptedTurnId === turnId;
		if (!interrupted && this.isActiveTurn(turnId) && this.state.state !== "idle") {
			const transition = transitionVoiceState(this.state, { type: "cancel", reason: "aborted" });
			this.state = transition.state;
			await this.applyEffects(transition.effects, adapter, "cancel");
		}
		return interrupted ? "interrupted" : "cancelled";
	}

	async startListening(_env: RuntimeEnv = {}): Promise<StartListeningResult> {
		if (this.state.state !== "idle") {
			return fail(
				{ code: "invalid_state", message: `Cannot start listening while ${this.state.state}`, state: this.state.state },
				this.snapshot(),
			);
		}
		const adapter = this.getAdapter();
		const gate = this.gate();
		const permissionError = this.permissionError(gate, ["microphone"]);
		if (permissionError) return fail(permissionError, this.snapshot());
		if (!adapter || typeof adapter.startCapture !== "function") {
			return fail(
				{ code: "adapter_unavailable", message: "Host adapter does not provide startCapture" },
				this.snapshot(),
			);
		}
		const transition = transitionVoiceState(this.state, { type: "start_listening" });
		if (!transition.ok) {
			return fail(
				{ code: "invalid_state", message: transition.reason ?? "Invalid state transition", state: this.state.state },
				this.snapshot(),
			);
		}
		this.state = transition.state;
		await this.applyEffects(transition.effects, adapter, "cancel");
		const turnId = this.state.activeTurnId ?? this.state.turnId;
		if (!this.isActiveTurn(turnId, "listening")) {
			return fail({ code: "cancelled", message: "Listening was cancelled" }, this.snapshot());
		}
		const begun = await this.beginCapture(adapter, turnId);
		if (!begun.ok) return fail(begun.error, this.snapshot());
		return { ok: true, state: this.snapshot(), turnId };
	}

	/**
	 * Start a Host-directed response turn without a user transcript. This is the
	 * handshake used by stream personas and other non-microphone callers: idle
	 * (or listening) moves to thinking, then `speak` can synthesize. Calling it
	 * while already thinking is idempotent. Speaking requires `response_ready`
	 * from `speak`, exactly like a transcript-driven turn.
	 */
	async beginResponse(): Promise<BeginResponseResult> {
		const adapter = this.getAdapter();
		const transition = transitionVoiceState(this.state, { type: "begin_response" });
		if (!transition.ok) {
			return fail(
				{
					code: "invalid_state",
					message: transition.reason ?? "Cannot begin a response",
					state: this.state.state,
				},
				this.snapshot(),
			);
		}
		this.state = transition.state;
		await this.applyEffects(transition.effects, adapter, "begin_response");
		const turnId = this.state.activeTurnId ?? this.state.turnId;
		if (this.state.state !== "thinking" || this.state.activeTurnId !== turnId) {
			return fail({ code: "cancelled", message: "Response turn was cancelled" }, this.snapshot());
		}
		return { ok: true, state: this.snapshot(), turnId };
	}

	async ingestTranscript(input: unknown, options: IngestTranscriptOptions = {}): Promise<IngestTranscriptResult> {
		let transcript: NormalizedTranscript;
		try {
			transcript = normalizeTranscript(input, { final: options.final, language: options.language });
		} catch (error) {
			return fail(toVoiceError(error), this.snapshot());
		}
		const before = this.state.state;
		if (transcript.final) {
			if (before !== "listening" && before !== "thinking") {
				return fail(
					{ code: "invalid_state", message: `Final transcript ignored while ${before}`, state: before },
					this.snapshot(),
				);
			}
		} else if (before !== "listening") {
			return fail(
				{ code: "invalid_state", message: `Partial transcript ignored while ${before}`, state: before },
				this.snapshot(),
			);
		}
		const adapter = this.getAdapter();
		const event =
			transcript.final
				? ({ type: "transcript_final", text: transcript.text } as const)
				: ({ type: "transcript_partial", text: transcript.text } as const);
		const transition = transitionVoiceState(this.state, event);
		if (!transition.ok) {
			return fail(
				{ code: "invalid_state", message: transition.reason ?? "Invalid state transition", state: before },
				this.snapshot(),
			);
		}
		this.state = transition.state;
		await this.applyEffects(transition.effects, adapter, "cancel");
		return { ok: true, state: this.snapshot(), transcript };
	}

	async transcribe(audio: unknown, env: RuntimeEnv = {}): Promise<TranscribeResult> {
		const before = this.state.state;
		if (before !== "listening" && before !== "thinking") {
			return fail(
				{ code: "invalid_state", message: `Cannot transcribe while ${before}`, state: before },
				this.snapshot(),
			);
		}
		const adapter = this.getAdapter();
		const gate = this.gate();
		const capture: SttCaptureSource = before === "listening" ? "microphone" : "provided";
		if (capture === "microphone") {
			const microphoneError = this.permissionError(gate, ["microphone"]);
			if (microphoneError) return fail(microphoneError, this.snapshot());
		}
		const planResult = planSttRequest(
			{
				audio,
				capture,
				language: env.language,
				prompt: env.prompt,
				format: env.format,
				sampleRate: env.sampleRate,
				channels: env.channels,
			},
			this.resolverFor(env, adapter),
		);
		if (!planResult.ok) return fail(planResult.error, this.snapshot());
		const plan = planResult.plan;
		const permissionError = this.permissionError(gate, plan.requiredPermissions);
		if (permissionError) return fail(permissionError, this.snapshot());
		if (!adapter || typeof adapter.transcribe !== "function") {
			return fail(
				{ code: "adapter_unavailable", message: "Host adapter does not provide transcribe" },
				this.snapshot(),
			);
		}

		let turnId: number;
		if (before === "listening") {
			const transition = transitionVoiceState(this.state, { type: "utterance_end" });
			if (!transition.ok) {
				return fail(
					{ code: "invalid_state", message: transition.reason ?? "Invalid state transition", state: this.state.state },
					this.snapshot(),
				);
			}
			this.state = transition.state;
			await this.applyEffects(transition.effects, adapter, "cancel");
			turnId = this.state.activeTurnId ?? this.state.turnId;
		} else {
			turnId = this.state.activeTurnId ?? this.state.turnId;
		}
		if (!this.isActiveTurn(turnId, "thinking")) {
			const outcome = this.state.interruptedTurnId === turnId ? "interrupted" : "cancelled";
			return fail(
				{
					code: outcome,
					message:
						outcome === "interrupted" ? "Transcription interrupted by barge-in" : "Transcription cancelled",
				},
				this.snapshot(),
			);
		}

		const controller = new AbortController();
		const detach = this.linkExternalAbort(env.signal, controller);
		const operation: ThinkingOperation = { turnId, controller };
		this.thinking = operation;
		try {
			const rawResult = adapter.transcribe(plan, { signal: controller.signal, turnId });
			const raw = await raceWithSignal(rawResult, controller.signal);
			if (controller.signal.aborted || !this.isActiveTurn(turnId, "thinking")) {
				throw new OperationAborted();
			}
			const transcript = normalizeTranscript(raw, { defaultFinal: true, language: env.language });
			const transition = transitionVoiceState(this.state, { type: "transcript_final", text: transcript.text });
			if (!transition.ok) {
				return fail(
					{ code: "invalid_state", message: transition.reason ?? "Invalid state transition", state: this.state.state },
					this.snapshot(),
				);
			}
			this.state = transition.state;
			await this.applyEffects(transition.effects, adapter, "cancel");
			if (this.thinking === operation) this.thinking = undefined;
			return { ok: true, state: this.snapshot(), transcript };
		} catch (error) {
			if (this.thinking === operation) this.thinking = undefined;
			if (controller.signal.aborted || this.state.activeTurnId !== turnId) {
				const outcome = await this.settleAborted(turnId, adapter);
				return fail(
					{
						code: outcome,
						message: outcome === "interrupted" ? "Transcription interrupted by barge-in" : "Transcription cancelled",
					},
					this.snapshot(),
				);
			}
			const voiceError = toVoiceError(error);
			await this.failActiveTurn(turnId, adapter, voiceError.message);
			return fail(voiceError, this.snapshot());
		} finally {
			detach();
		}
	}

	async speak(text: unknown, env: RuntimeEnv = {}): Promise<SpeakResult> {
		if (this.state.state !== "thinking") {
			return fail(
				{ code: "invalid_state", message: `Cannot speak while ${this.state.state}`, state: this.state.state },
				this.snapshot(),
			);
		}
		const adapter = this.getAdapter();
		const gate = this.gate();
		const planResult = planTtsRequest(
			{
				text: text as string,
				voice: env.voice,
				format: env.format,
				sampleRate: env.sampleRate,
				speed: env.speed,
				language: env.language,
			},
			this.resolverFor(env, adapter),
		);
		if (!planResult.ok) return fail(planResult.error, this.snapshot());
		const plan = planResult.plan;
		const permissionError = this.permissionError(gate, plan.requiredPermissions);
		if (permissionError) return fail(permissionError, this.snapshot());
		if (!adapter || typeof adapter.synthesize !== "function") {
			return fail(
				{ code: "adapter_unavailable", message: "Host adapter does not provide synthesize" },
				this.snapshot(),
			);
		}
		const timeline = timelineFor(plan.text, env, plan.speed);

		const transition = transitionVoiceState(this.state, { type: "response_ready" });
		if (!transition.ok) {
			return fail(
				{ code: "invalid_state", message: transition.reason ?? "Invalid state transition", state: this.state.state },
				this.snapshot(),
			);
		}
		this.state = transition.state;
		await this.applyEffects(transition.effects, adapter, "cancel");
		const turnId = this.state.activeTurnId ?? this.state.turnId;
		if (!this.isActiveTurn(turnId, "speaking")) {
			const outcome = this.state.interruptedTurnId === turnId ? "interrupted" : "cancelled";
			return fail(
				{
					code: outcome,
					message: outcome === "interrupted" ? "Speech interrupted by barge-in" : "Speech cancelled",
				},
				this.snapshot(),
			);
		}

		const controller = new AbortController();
		const detach = this.linkExternalAbort(env.signal, controller);
		const operation: SpeechOperation = { turnId, controller };
		this.speech = operation;
		const callOptions: VoiceCallOptions = { signal: controller.signal, turnId };
		let iterator: AsyncIterator<unknown> | undefined;
		let chunks = 0;
		let bytes = 0;

		try {
			const source = adapter.synthesize(plan, callOptions);
			const resolvedSource = await raceWithSignal(source, controller.signal);
			iterator = toAsyncIterator(resolvedSource);
			while (true) {
				const step = await raceWithSignal(iterator.next(), controller.signal);
				if (step.done) break;
				if (controller.signal.aborted || !this.isActiveTurn(turnId, "speaking")) {
					throw new OperationAborted();
				}
				const chunk = normalizeAudioChunk(step.value, {
					format: plan.format,
					sampleRate: plan.sampleRate,
					channels: 1,
					sequence: chunks,
					final: false,
				});
				chunks += 1;
				bytes += chunk.byteLength;
				if (typeof adapter.play === "function") {
					await raceWithSignal(adapter.play(chunk, callOptions), controller.signal);
				}
			}
			if (controller.signal.aborted || !this.isActiveTurn(turnId, "speaking")) {
				throw new OperationAborted();
			}
			if (this.speech === operation) this.speech = undefined;
			const finish = transitionVoiceState(this.state, { type: "speech_finished" });
			this.state = finish.state;
			await this.applyEffects(finish.effects, adapter, "cancel");
			return { ok: true, state: this.snapshot(), chunks, bytes, timeline };
		} catch (error) {
			if (this.speech === operation) this.speech = undefined;
			if (iterator && typeof iterator.return === "function") {
				try {
					const returned = iterator.return();
					if (returned && typeof (returned as Promise<unknown>).catch === "function") {
						(returned as Promise<unknown>).catch(() => {});
					}
				} catch {
					// Contained: closing a broken adapter iterator must not mask the primary error.
				}
			}
			if (controller.signal.aborted || this.state.activeTurnId !== turnId) {
				const outcome = await this.settleAborted(turnId, adapter);
				return fail(
					{
						code: outcome,
						message: outcome === "interrupted" ? "Speech interrupted by barge-in" : "Speech cancelled",
					},
					this.snapshot(),
				);
			}
			const voiceError = toVoiceError(error);
			await this.failActiveTurn(turnId, adapter, voiceError.message);
			return fail(voiceError, this.snapshot());
		} finally {
			detach();
		}
	}

	async bargeIn(): Promise<BargeInResult> {
		const before = this.state.state;
		if (before !== "speaking" && before !== "thinking") {
			return fail(
				{ code: "invalid_state", message: `Cannot barge in while ${before}`, state: before },
				this.snapshot(),
			);
		}
		const adapter = this.getAdapter();
		const gate = this.gate();
		const microphoneError = this.permissionError(gate, ["microphone"]);
		const cannotCapture = !adapter || typeof adapter.startCapture !== "function";
		const transition = transitionVoiceState(this.state, { type: "barge_in" });
		if (!transition.ok) {
			return fail(
				{ code: "invalid_state", message: transition.reason ?? "Invalid state transition", state: before },
				this.snapshot(),
			);
		}
		const interruptedTurnId = transition.state.interruptedTurnId;

		if (microphoneError || cannotCapture) {
			// Interruption always stops playback/aborts work, but without permission or a
			// capture adapter the session settles directly in idle instead of staying listening.
			const cancelled = transitionVoiceState(transition.state, { type: "cancel", reason: "barge_in_unavailable" });
			this.state = cancelled.state;
			await this.applyEffects([...transition.effects, ...cancelled.effects], adapter, "barge_in");
			const warning: VoiceWarning = microphoneError
				? { code: "permission_denied", message: microphoneError.message, missing: microphoneError.missing }
				: { code: "adapter_unavailable", message: "Host adapter does not provide startCapture" };
			return {
				ok: true,
				state: this.snapshot(),
				interrupted: true,
				turnId: this.state.turnId,
				interruptedTurnId,
				warning,
			};
		}

		this.state = transition.state;
		await this.applyEffects(transition.effects, adapter, "barge_in");
		const newTurnId = this.state.activeTurnId ?? this.state.turnId;
		if (!this.isActiveTurn(newTurnId, "listening")) {
			return fail({ code: "cancelled", message: "Barge-in capture was cancelled" }, this.snapshot());
		}
		const begun = await this.beginCapture(adapter, newTurnId);
		if (!begun.ok) return fail(begun.error, this.snapshot());
		return {
			ok: true,
			state: this.snapshot(),
			interrupted: true,
			turnId: newTurnId,
			interruptedTurnId,
		};
	}

	async cancel(): Promise<CancelResult> {
		if (this.state.state === "idle") {
			return { ok: true, state: this.snapshot(), cancelled: false, effects: [] };
		}
		const adapter = this.getAdapter();
		const transition = transitionVoiceState(this.state, { type: "cancel" });
		if (!transition.ok) {
			return fail(
				{ code: "invalid_state", message: transition.reason ?? "Invalid state transition", state: this.state.state },
				this.snapshot(),
			);
		}
		this.state = transition.state;
		await this.applyEffects(transition.effects, adapter, "cancel");
		return { ok: true, state: this.snapshot(), cancelled: true, effects: [...transition.effects] };
	}

	async sendExternal(input: ExternalSendInput, env: RuntimeEnv = {}): Promise<SendExternalResult> {
		const adapter = this.getAdapter();
		const gate = this.gate();
		const permissionError = this.permissionError(gate, ["external-send"]);
		if (permissionError) return fail(permissionError, this.snapshot());
		if (!adapter || typeof adapter.sendExternal !== "function") {
			return fail(
				{ code: "adapter_unavailable", message: "Host adapter does not provide sendExternal" },
				this.snapshot(),
			);
		}
		if (!input || typeof input !== "object") {
			return fail({ code: "invalid_request", message: "External send payload must be an object" }, this.snapshot());
		}
		if (input.kind !== undefined && input.kind !== "text" && input.kind !== "audio") {
			return fail({ code: "invalid_request", message: "kind must be text or audio" }, this.snapshot());
		}
		const destination = normalizeOptionalString(input.destination, "destination");
		if (!destination.ok) return fail(destination.error, this.snapshot());
		const metadata = normalizeMetadata(input.metadata);
		if (!metadata.ok) return fail(metadata.error, this.snapshot());
		const hasText = input.text !== undefined && input.text !== null;
		const hasAudio = input.audio !== undefined && input.audio !== null;
		if (hasText && hasAudio) {
			return fail({ code: "invalid_request", message: "Provide either text or audio, not both" }, this.snapshot());
		}
		if (!hasText && !hasAudio) {
			return fail({ code: "invalid_request", message: "External send requires text or audio" }, this.snapshot());
		}
		const inferredKind = hasAudio ? "audio" : "text";
		if (input.kind !== undefined && input.kind !== inferredKind) {
			return fail(
				{ code: "invalid_request", message: `kind "${input.kind}" does not match the provided payload` },
				this.snapshot(),
			);
		}

		let request: ExternalSendRequest;
		if (inferredKind === "text") {
			if (typeof input.text !== "string") {
				return fail({ code: "invalid_request", message: "text must be a string" }, this.snapshot());
			}
			const text = cleanVoiceText(input.text);
			if (!text) {
				return fail({ code: "empty_text", message: "External text payload must not be empty" }, this.snapshot());
			}
			request = { kind: "text", text };
		} else {
			let audio: NormalizedAudioChunk;
			try {
				audio = normalizeAudioChunk(input.audio, {
					format: env.format,
					sampleRate: env.sampleRate,
					channels: env.channels,
				});
			} catch (error) {
				return fail(toVoiceError(error), this.snapshot());
			}
			request = { kind: "audio", audio };
		}
		if (destination.value !== undefined) request.destination = destination.value;
		if (metadata.metadata !== undefined) request.metadata = metadata.metadata;

		const controller = new AbortController();
		const detach = this.linkExternalAbort(env.signal, controller);
		try {
			const result = await raceWithSignal(
				adapter.sendExternal(request, { signal: controller.signal, turnId: this.state.turnId }),
				controller.signal,
			);
			if (controller.signal.aborted) {
				return fail({ code: "cancelled", message: "External send cancelled" }, this.snapshot());
			}
			return {
				ok: true,
				state: this.snapshot(),
				kind: request.kind,
				destination: request.destination ?? null,
				result,
			};
		} catch (error) {
			if (controller.signal.aborted) {
				return fail({ code: "cancelled", message: "External send cancelled" }, this.snapshot());
			}
			return fail(toVoiceError(error), this.snapshot());
		} finally {
			detach();
		}
	}

	getStatus(env: RuntimeEnv = {}): VoiceStatus {
		const adapter = this.getAdapter();
		const gate = this.gate();
		const resolver = this.resolverFor(env, adapter);
		const permissions = gate.snapshot();
		const speechResolution = resolveSpeechRole("speech", resolver);
		const dictationResolution = resolveSpeechRole("dictation", resolver);
		const adapterStatus: AdapterStatus = {
			available: Boolean(adapter),
			name: adapter?.name ?? null,
			capture: typeof adapter?.startCapture === "function",
			synthesize: typeof adapter?.synthesize === "function",
			play: typeof adapter?.play === "function",
			transcribe: typeof adapter?.transcribe === "function",
			sendExternal: typeof adapter?.sendExternal === "function",
		};
		const canMicrophone = permissions.microphone.granted;
		const canAudioDevice = permissions["audio-device"].granted;
		const canExternalSend = permissions["external-send"].granted;
		const speechAllowed =
			speechResolution.available && (!speechResolution.binding.external || canExternalSend);
		const dictationAllowed =
			dictationResolution.available && (!dictationResolution.binding.external || canExternalSend);
		return {
			state: this.snapshot(),
			permissions,
			adapter: adapterStatus,
			roles: {
				speech: roleStatus("speech", speechResolution),
				dictation: roleStatus("dictation", dictationResolution),
			},
			capabilities: {
				listen: canMicrophone && adapterStatus.capture,
				speak: canAudioDevice && adapterStatus.synthesize && speechAllowed,
				transcribe: canMicrophone && adapterStatus.transcribe && dictationAllowed,
				sendExternal: canExternalSend && adapterStatus.sendExternal,
			},
		};
	}
}
