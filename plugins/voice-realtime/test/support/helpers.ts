import type {
	ExternalSendRequest,
	NormalizedAudioChunk,
	SpeechRoleBinding,
	SpeechRoleName,
	SttRequestPlan,
	TtsRequestPlan,
	VoiceCallOptions,
	VoiceCaptureHandle,
	VoiceHostAdapter,
} from "../../src/types.ts";

export const localRoles: Record<SpeechRoleName, SpeechRoleBinding> = {
	speech: { role: "speech", selector: "@speech", provider: "local", model: "phonon-test", external: false },
	dictation: { role: "dictation", selector: "@dictation", provider: "local", model: "fluid-test", external: false },
};

export const externalRoles: Record<SpeechRoleName, SpeechRoleBinding> = {
	speech: { role: "speech", selector: "@speech", provider: "openai", model: "tts-1", external: true },
	dictation: { role: "dictation", selector: "@dictation", provider: "openai", model: "whisper-1", external: true },
};

export function deferred<T = void>(): {
	promise: Promise<T>;
	resolve: (value: T | PromiseLike<T>) => void;
	reject: (reason?: unknown) => void;
} {
	const { promise, resolve, reject } = Promise.withResolvers<T>();
	return { promise, resolve, reject };
}

export async function waitFor(condition: () => boolean, attempts = 300): Promise<void> {
	for (let i = 0; i < attempts; i++) {
		if (condition()) return;
		await Promise.resolve();
	}
	throw new Error("waitFor: condition not satisfied");
}

export interface AdapterCalls {
	startCapture: Array<{ turnId: number; signal: AbortSignal }>;
	stopCapture: number;
	synthesize: Array<{ plan: TtsRequestPlan; signal: AbortSignal; turnId: number }>;
	play: NormalizedAudioChunk[];
	playSignals: AbortSignal[];
	stopPlayback: number;
	transcribe: Array<{ plan: SttRequestPlan; signal: AbortSignal; turnId: number }>;
	sendExternal: Array<{ request: ExternalSendRequest; signal: AbortSignal; turnId: number }>;
	stopHandleCalls: number;
}

export interface MockAdapterOptions {
	roles?: Partial<Record<SpeechRoleName, SpeechRoleBinding | undefined>>;
	returnHandle?: boolean;
	startCapture?: (options: VoiceCallOptions) => Promise<VoiceCaptureHandle | void> | VoiceCaptureHandle | void;
	synthesize?: (plan: TtsRequestPlan, options: VoiceCallOptions) => unknown;
	transcribe?: (plan: SttRequestPlan, options: VoiceCallOptions) => unknown;
	play?: (chunk: NormalizedAudioChunk, options: VoiceCallOptions) => Promise<void> | void;
	sendExternal?: (request: ExternalSendRequest, options: VoiceCallOptions) => unknown;
}

export function createMockAdapter(options: MockAdapterOptions = {}): {
	adapter: VoiceHostAdapter;
	calls: AdapterCalls;
} {
	const calls: AdapterCalls = {
		startCapture: [],
		stopCapture: 0,
		synthesize: [],
		play: [],
		playSignals: [],
		stopPlayback: 0,
		transcribe: [],
		sendExternal: [],
		stopHandleCalls: 0,
	};
	const roles = options.roles ?? localRoles;
	const adapter: VoiceHostAdapter = {
		name: "mock",
		resolveRole: (role) => roles[role],
		async startCapture(callOptions) {
			calls.startCapture.push({ turnId: callOptions.turnId, signal: callOptions.signal });
			if (options.startCapture) return options.startCapture(callOptions);
			if (options.returnHandle === false) return;
			return {
				stop: () => {
					calls.stopHandleCalls += 1;
				},
			};
		},
		async stopCapture() {
			calls.stopCapture += 1;
		},
		synthesize(plan, callOptions) {
			calls.synthesize.push({ plan, signal: callOptions.signal, turnId: callOptions.turnId });
			if (options.synthesize) return options.synthesize(plan, callOptions);
			return [{ data: "AQIDBA==", format: "pcm16", sampleRate: plan.sampleRate, channels: 1 }];
		},
		async play(chunk, callOptions) {
			calls.play.push(chunk);
			calls.playSignals.push(callOptions.signal);
			if (options.play) await options.play(chunk, callOptions);
		},
		async stopPlayback() {
			calls.stopPlayback += 1;
		},
		transcribe(plan, callOptions) {
			calls.transcribe.push({ plan, signal: callOptions.signal, turnId: callOptions.turnId });
			if (options.transcribe) return options.transcribe(plan, callOptions);
			return { text: "hello world", final: true, language: plan.language };
		},
		sendExternal(request, callOptions) {
			calls.sendExternal.push({ request, signal: callOptions.signal, turnId: callOptions.turnId });
			if (options.sendExternal) return options.sendExternal(request, callOptions);
			return { delivered: true, kind: request.kind };
		},
	};
	return { adapter, calls };
}
