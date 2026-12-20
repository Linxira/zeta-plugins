import type {
	AudioFormat,
	HostModelQuery,
	HostModelResolution,
	HostRoleResolver,
	NormalizedAudioChunk,
	SpeechRoleBinding,
	SpeechRoleName,
	SttCaptureSource,
	SttPlanInput,
	SttRequestPlan,
	TtsPlanInput,
	TtsRequestPlan,
	VoiceError,
	VoicePermission,
} from "./types.ts";
import {
	DEFAULT_AUDIO_FORMAT,
	DEFAULT_CHANNELS,
	DEFAULT_SAMPLE_RATE,
	MAX_CHANNELS,
	MAX_SAMPLE_RATE,
	MIN_CHANNELS,
	MIN_SAMPLE_RATE,
	cleanVoiceText,
	isLanguageCode,
	isVoiceNormalizationError,
	normalizeAudioChunk,
	normalizeAudioFormat,
} from "./normalize.ts";

export type PlanResult<T> = { ok: true; plan: T } | { ok: false; error: VoiceError };

function errorResult(code: string, message: string, extra: Partial<VoiceError> = {}): { ok: false; error: VoiceError } {
	return { ok: false, error: { code, message, ...extra } };
}

export function roleSelectorFor(role: SpeechRoleName): string {
	return `@${role}`;
}

export type RoleResolution =
	| { available: true; binding: SpeechRoleBinding }
	| { available: false; role: SpeechRoleName; selector: string; reason: string };

/**
 * Validate a role binding returned by a Host resolver. Unknown `external`
 * state fails closed (treated as external) so an unannotated remote role can
 * never bypass the external-send grant.
 */
export function sanitizeRoleBinding(role: SpeechRoleName, raw: unknown): SpeechRoleBinding | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const candidate = raw as Record<string, unknown>;
	if (candidate.role !== undefined && candidate.role !== role) return undefined;
	if (typeof candidate.provider !== "string" || !candidate.provider.trim()) return undefined;
	if (typeof candidate.model !== "string" || !candidate.model.trim()) return undefined;
	const selector =
		typeof candidate.selector === "string" && candidate.selector.trim()
			? candidate.selector.trim()
			: roleSelectorFor(role);
	const external = candidate.external === false ? false : true;
	return {
		role,
		selector,
		provider: candidate.provider.trim(),
		model: candidate.model.trim(),
		external,
	};
}

export function resolveSpeechRole(
	role: SpeechRoleName,
	source?: SpeechRoleBinding | HostRoleResolver | null,
): RoleResolution {
	const selector = roleSelectorFor(role);
	if (source === undefined || source === null) {
		return { available: false, role, selector, reason: `Zeta model role ${selector} is not configured` };
	}
	let candidate: unknown;
	try {
		candidate = typeof source === "function" ? source(role) : source;
	} catch (error) {
		return {
			available: false,
			role,
			selector,
			reason: error instanceof Error ? error.message : "role resolver threw",
		};
	}
	const binding = sanitizeRoleBinding(role, candidate);
	if (!binding) {
		return { available: false, role, selector, reason: `Zeta model role ${selector} is unavailable` };
	}
	return { available: true, binding };
}

export function isExternalProvider(provider: string): boolean {
	const normalized = provider.trim().toLowerCase();
	return !(normalized === "local" || normalized.startsWith("local/") || normalized.startsWith("local-"));
}

/**
 * Resolve Zeta's `speech` (TTS) and `dictation` (STT) model roles through the
 * Host's `ctx.models.resolve("@role")` facade. Non-local providers are marked
 * external and therefore require the external-send Host grant.
 */
export function hostModelsRoleResolver(models: HostModelQuery | null | undefined): HostRoleResolver {
	return (role: SpeechRoleName): SpeechRoleBinding | undefined => {
		if (!models || typeof models.resolve !== "function") return undefined;
		let resolved: HostModelResolution | undefined | null;
		try {
			resolved = models.resolve(roleSelectorFor(role));
		} catch {
			return undefined;
		}
		if (!resolved || typeof resolved !== "object") return undefined;
		if (typeof resolved.provider !== "string" || !resolved.provider.trim()) return undefined;
		const modelId =
			typeof resolved.id === "string" && resolved.id.trim()
				? resolved.id.trim()
				: typeof resolved.model === "string" && resolved.model.trim()
					? resolved.model.trim()
					: undefined;
		if (!modelId) return undefined;
		const provider = resolved.provider.trim();
		const external = typeof resolved.external === "boolean" ? resolved.external : isExternalProvider(provider);
		return { role, selector: roleSelectorFor(role), provider, model: modelId, external };
	};
}

function parseSampleRate(
	value: unknown,
	fallback: number,
): { ok: true; value: number } | { ok: false; error: VoiceError } {
	if (value === undefined || value === null) return { ok: true, value: fallback };
	if (typeof value !== "number" || !Number.isInteger(value) || value < MIN_SAMPLE_RATE || value > MAX_SAMPLE_RATE) {
		return errorResult("invalid_sample_rate", `sampleRate must be an integer between ${MIN_SAMPLE_RATE} and ${MAX_SAMPLE_RATE}`);
	}
	return { ok: true, value };
}

function parseChannels(
	value: unknown,
	fallback: number,
): { ok: true; value: number } | { ok: false; error: VoiceError } {
	if (value === undefined || value === null) return { ok: true, value: fallback };
	if (typeof value !== "number" || !Number.isInteger(value) || value < MIN_CHANNELS || value > MAX_CHANNELS) {
		return errorResult("invalid_channels", `channels must be an integer between ${MIN_CHANNELS} and ${MAX_CHANNELS}`);
	}
	return { ok: true, value };
}

function parseLanguage(value: unknown): { ok: true; value?: string } | { ok: false; error: VoiceError } {
	if (value === undefined || value === null) return { ok: true };
	if (typeof value !== "string") {
		return errorResult("invalid_language", "language must be a string");
	}
	const trimmed = value.trim();
	if (!trimmed || !isLanguageCode(trimmed)) {
		return errorResult("invalid_language", "language must be a BCP-47-like code such as en or zh-CN");
	}
	return { ok: true, value: trimmed };
}

function parseVoice(value: unknown): { ok: true; value?: string } | { ok: false; error: VoiceError } {
	if (value === undefined || value === null) return { ok: true };
	if (typeof value !== "string") return errorResult("invalid_voice", "voice must be a string");
	const trimmed = value.trim();
	if (!trimmed || trimmed.length > 128) {
		return errorResult("invalid_voice", "voice must be a non-empty string of at most 128 characters");
	}
	return { ok: true, value: trimmed };
}

function parseSpeed(value: unknown): { ok: true; value?: number } | { ok: false; error: VoiceError } {
	if (value === undefined || value === null) return { ok: true };
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0.5 || value > 2) {
		return errorResult("invalid_speed", "speed must be a number between 0.5 and 2.0");
	}
	return { ok: true, value };
}

function parsePrompt(value: unknown): { ok: true; value?: string } | { ok: false; error: VoiceError } {
	if (value === undefined || value === null) return { ok: true };
	if (typeof value !== "string") return errorResult("invalid_prompt", "prompt must be a string");
	const trimmed = value.trim();
	if (!trimmed) return errorResult("invalid_prompt", "prompt must not be empty");
	return { ok: true, value: trimmed };
}

function parseFormat(value: unknown): { ok: true; value: AudioFormat } | { ok: false; error: VoiceError } {
	try {
		return { ok: true, value: normalizeAudioFormat(value, DEFAULT_AUDIO_FORMAT) };
	} catch (error) {
		return errorResult(
			isVoiceNormalizationError(error) ? error.code : "unsupported_audio_format",
			error instanceof Error ? error.message : "Unsupported audio format",
		);
	}
}

/**
 * Plan a TTS request against the Host's `speech` model role (or a callback
 * resolver). Planning is pure: it validates inputs and lists required Host
 * grants without performing synthesis or playback.
 */
export function planTtsRequest(
	input: TtsPlanInput,
	roleSource: SpeechRoleBinding | HostRoleResolver | undefined,
): PlanResult<TtsRequestPlan> {
	if (!input || typeof input !== "object") return errorResult("invalid_text", "TTS request input must be an object");
	if (typeof input.text !== "string") return errorResult("invalid_text", "TTS text must be a string");
	const text = cleanVoiceText(input.text);
	if (!text) return errorResult("empty_text", "TTS text must not be empty");

	const resolution = resolveSpeechRole("speech", roleSource);
	if (!resolution.available) {
		return errorResult("role_unavailable", `Zeta model role @speech is unavailable: ${resolution.reason}`, {
			role: "speech",
		});
	}
	const binding = resolution.binding;

	const format = parseFormat(input.format);
	if (!format.ok) return { ok: false, error: format.error };
	const sampleRate = parseSampleRate(input.sampleRate, DEFAULT_SAMPLE_RATE);
	if (!sampleRate.ok) return { ok: false, error: sampleRate.error };
	const voice = parseVoice(input.voice);
	if (!voice.ok) return { ok: false, error: voice.error };
	const speed = parseSpeed(input.speed);
	if (!speed.ok) return { ok: false, error: speed.error };
	const language = parseLanguage(input.language);
	if (!language.ok) return { ok: false, error: language.error };

	const requiredPermissions: VoicePermission[] = ["audio-device"];
	if (binding.external) requiredPermissions.push("external-send");

	const plan: TtsRequestPlan = {
		kind: "tts",
		role: "speech",
		selector: binding.selector,
		provider: binding.provider,
		model: binding.model,
		external: binding.external,
		text,
		format: format.value,
		sampleRate: sampleRate.value,
		requiredPermissions,
	};
	if (voice.value !== undefined) plan.voice = voice.value;
	if (speed.value !== undefined) plan.speed = speed.value;
	if (language.value !== undefined) plan.language = language.value;
	return { ok: true, plan };
}

/**
 * Plan an STT request against the Host's `dictation` model role (or a callback
 * resolver). Normalizes the audio chunk and lists required Host grants based
 * on capture source and whether the role is external.
 */
export function planSttRequest(
	input: SttPlanInput,
	roleSource: SpeechRoleBinding | HostRoleResolver | undefined,
): PlanResult<SttRequestPlan> {
	if (!input || typeof input !== "object") return errorResult("invalid_request", "STT request input must be an object");

	let capture: SttCaptureSource = "provided";
	if (input.capture !== undefined) {
		if (input.capture !== "microphone" && input.capture !== "provided") {
			return errorResult("invalid_capture", 'capture must be "microphone" or "provided"');
		}
		capture = input.capture;
	}

	const resolution = resolveSpeechRole("dictation", roleSource);
	if (!resolution.available) {
		return errorResult("role_unavailable", `Zeta model role @dictation is unavailable: ${resolution.reason}`, {
			role: "dictation",
		});
	}
	const binding = resolution.binding;

	const format = parseFormat(input.format);
	if (!format.ok) return { ok: false, error: format.error };
	const sampleRate = parseSampleRate(input.sampleRate, DEFAULT_SAMPLE_RATE);
	if (!sampleRate.ok) return { ok: false, error: sampleRate.error };
	const channels = parseChannels(input.channels, DEFAULT_CHANNELS);
	if (!channels.ok) return { ok: false, error: channels.error };

	let audio: NormalizedAudioChunk;
	try {
		audio = normalizeAudioChunk(input.audio, {
			format: format.value,
			sampleRate: sampleRate.value,
			channels: channels.value,
		});
	} catch (error) {
		if (isVoiceNormalizationError(error)) return errorResult(error.code, error.message);
		return errorResult("malformed_audio_chunk", error instanceof Error ? error.message : "Malformed audio chunk");
	}

	const language = parseLanguage(input.language);
	if (!language.ok) return { ok: false, error: language.error };
	const prompt = parsePrompt(input.prompt);
	if (!prompt.ok) return { ok: false, error: prompt.error };

	const requiredPermissions: VoicePermission[] = [];
	if (capture === "microphone") requiredPermissions.push("microphone");
	if (binding.external) requiredPermissions.push("external-send");

	const plan: SttRequestPlan = {
		kind: "stt",
		role: "dictation",
		selector: binding.selector,
		provider: binding.provider,
		model: binding.model,
		external: binding.external,
		audio,
		capture,
		requiredPermissions,
	};
	if (language.value !== undefined) plan.language = language.value;
	if (prompt.value !== undefined) plan.prompt = prompt.value;
	return { ok: true, plan };
}
