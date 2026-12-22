/**
 * Host glue between voice-realtime and stream-persona.
 *
 * `speak` is the stream persona's voice adapter: it checks the stream state and
 * Host grant, starts a voice response turn, synthesizes, and hands the timeline
 * to the companion performance layer. `syncStream` maps pause/stop/safe-mode to
 * voice cancellation. Every failure is structured and never throws into the
 * director dispatch path.
 */

import type {
	BridgeSpeakInput,
	BridgeSpeakResult,
	BridgeStatus,
	BridgeStopResult,
	StreamGrantName,
	StreamStatus,
	VoiceErrorLike,
	VoiceOperationLike,
	VoiceRuntimeLike,
	VoiceStateSnapshot,
	VoiceStreamBridge,
	VoiceStreamBridgeOptions,
} from "./types.ts";

const MAX_TEXT_CHARS = 280;

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanText(value: unknown): string {
	if (typeof value !== "string") return "";
	return value.replace(/\s+/g, " ").trim().slice(0, MAX_TEXT_CHARS);
}

function isStreamStatus(value: unknown): value is StreamStatus {
	return (
		value === "idle" ||
		value === "live" ||
		value === "paused" ||
		value === "stopped" ||
		value === "safe_mode"
	);
}

function isVoiceState(value: unknown): value is VoiceStateSnapshot["state"] {
	return value === "idle" || value === "listening" || value === "thinking" || value === "speaking";
}

function snapshotOf(value: unknown): VoiceStateSnapshot | null {
	if (!isObject(value)) return null;
	const state = value.state;
	if (!isVoiceState(state)) return null;
	return {
		state,
		turnId: typeof value.turnId === "number" && Number.isFinite(value.turnId) ? value.turnId : 0,
		activeTurnId:
			typeof value.activeTurnId === "number" && Number.isFinite(value.activeTurnId)
				? value.activeTurnId
				: null,
		lastError: typeof value.lastError === "string" ? value.lastError : null,
	};
}

function errorOf(value: unknown): VoiceErrorLike | undefined {
	if (!isObject(value)) return undefined;
	const code = typeof value.code === "string" ? value.code : undefined;
	const message = typeof value.message === "string" ? value.message : undefined;
	const missing = Array.isArray(value.missing)
		? value.missing.filter((entry): entry is string => typeof entry === "string")
		: undefined;
	if (code === undefined && message === undefined && missing === undefined) return undefined;
	return {
		...(code !== undefined ? { code } : {}),
		...(message !== undefined ? { message } : {}),
		...(missing !== undefined ? { missing } : {}),
	};
}

function safeGetState(runtime: unknown): VoiceStateSnapshot | null {
	if (!isObject(runtime) || typeof runtime.getState !== "function") return null;
	try {
		return snapshotOf((runtime as VoiceRuntimeLike).getState());
	} catch {
		return null;
	}
}

function safeStreamStatus(options: VoiceStreamBridgeOptions): StreamStatus {
	try {
		const snapshot = options.getStreamStatus();
		return isObject(snapshot) && isStreamStatus(snapshot.status) ? snapshot.status : "idle";
	} catch {
		return "idle";
	}
}

function safeGrant(options: VoiceStreamBridgeOptions, grant: StreamGrantName): boolean {
	try {
		return options.hasStreamGrant(grant) === true;
	} catch {
		return false;
	}
}

function safeVoicePermission(
	options: VoiceStreamBridgeOptions,
	permission: "audio-device",
): boolean | null {
	if (typeof options.getVoicePermissions !== "function") return null;
	try {
		const permissions = options.getVoicePermissions();
		return isObject(permissions) && permissions[permission] === false ? false : true;
	} catch {
		return false;
	}
}

function notifyTimeline(options: VoiceStreamBridgeOptions, timeline: unknown): void {
	if (timeline === undefined || typeof options.onTimeline !== "function") return;
	try {
		options.onTimeline(timeline);
	} catch {
		// A companion/renderer callback must not break speech dispatch.
	}
}

export function createVoiceStreamBridge(options: VoiceStreamBridgeOptions): VoiceStreamBridge {
	if (!isObject(options) || !isObject(options.runtime)) {
		throw new TypeError("createVoiceStreamBridge requires a voice runtime");
	}
	if (typeof options.getStreamStatus !== "function" || typeof options.hasStreamGrant !== "function") {
		throw new TypeError("createVoiceStreamBridge requires getStreamStatus and hasStreamGrant");
	}

	const runtime = options.runtime;
	let busy = false;

	function status(): BridgeStatus {
		const voice = safeGetState(runtime);
		const streamStatus = safeStreamStatus(options);
		const speakGranted = safeGrant(options, "voice-output");
		const audio = safeVoicePermission(options, "audio-device");
		return {
			streamStatus,
			voiceState: voice?.state ?? null,
			activeTurnId: voice?.activeTurnId ?? null,
			lastError: voice?.lastError ?? null,
			speakGranted,
			voiceAudioDeviceGranted: audio,
			busy,
			canSpeak: streamStatus === "live" && speakGranted && audio !== false && !busy,
		};
	}

	function publish(): void {
		if (typeof options.onStateChange !== "function") return;
		try {
			options.onStateChange(status());
		} catch {
			// Observers are best-effort.
		}
	}

	async function stop(): Promise<BridgeStopResult> {
		const before = safeGetState(runtime);
		if (before === null) {
			return { ok: false, cancelled: false, state: null, error: { code: "invalid_adapter", message: "Voice runtime state is unavailable" } };
		}
		if (before.state === "idle") {
			return { ok: true, cancelled: false, state: before };
		}
		try {
			const result = (await runtime.cancel()) as VoiceOperationLike<{ cancelled: boolean }> | undefined;
			const after = safeGetState(runtime);
			publish();
			if (isObject(result) && result.ok === false) {
				return {
					ok: false,
					cancelled: false,
					state: after ?? before,
					...(errorOf(result.error) !== undefined ? { error: errorOf(result.error) } : {}),
				};
			}
			return { ok: true, cancelled: true, state: after ?? before };
		} catch (error) {
			return {
				ok: false,
				cancelled: false,
				state: safeGetState(runtime) ?? before,
				error: { code: "adapter_error", message: error instanceof Error ? error.message : String(error) },
			};
		}
	}

	async function speak(input: BridgeSpeakInput): Promise<BridgeSpeakResult> {
		const text = cleanText(input?.text);
		if (text.length === 0) {
			return { ok: false, skipped: "empty_text", state: safeGetState(runtime) };
		}
		const streamStatus = safeStreamStatus(options);
		if (streamStatus !== "live") {
			return { ok: false, skipped: "stream_not_live", state: safeGetState(runtime) };
		}
		if (!safeGrant(options, "voice-output")) {
			return { ok: false, skipped: "host_grant_required", state: safeGetState(runtime) };
		}
		const audio = safeVoicePermission(options, "audio-device");
		if (audio === false) {
			return {
				ok: false,
				skipped: "host_grant_required",
				state: safeGetState(runtime),
				missing: ["audio-device"],
			};
		}
		if (busy) {
			return { ok: false, skipped: "voice_busy", state: safeGetState(runtime) };
		}
		if (typeof runtime.beginResponse !== "function" || typeof runtime.speak !== "function") {
			return { ok: false, skipped: "invalid_adapter", state: safeGetState(runtime) };
		}

		busy = true;
		try {
			const begun = await runtime.beginResponse();
			if (!isObject(begun) || begun.ok !== true) {
				return {
					ok: false,
					state: safeGetState(runtime),
					...(isObject(begun) && errorOf(begun.error) !== undefined
						? { error: errorOf(begun.error) }
						: { error: { code: "invalid_state", message: "Voice response turn could not start" } }),
				};
			}
			const spoken = await runtime.speak(text);
			const state = safeGetState(runtime);
			if (!isObject(spoken) || spoken.ok !== true) {
				return {
					ok: false,
					state,
					...(isObject(spoken) && errorOf(spoken.error) !== undefined
						? { error: errorOf(spoken.error) }
						: { error: { code: "adapter_error", message: "Voice speech failed" } }),
				};
			}
			const timeline = isObject(spoken) && "timeline" in spoken ? spoken.timeline : undefined;
			notifyTimeline(options, timeline);
			const chunks = isObject(spoken) && typeof spoken.chunks === "number" ? spoken.chunks : undefined;
			const bytes = isObject(spoken) && typeof spoken.bytes === "number" ? spoken.bytes : undefined;
			return {
				ok: true,
				state,
				...(timeline !== undefined ? { timeline } : {}),
				...(chunks !== undefined ? { chunks } : {}),
				...(bytes !== undefined ? { bytes } : {}),
			};
		} catch (error) {
			return {
				ok: false,
				state: safeGetState(runtime),
				error: { code: "adapter_error", message: error instanceof Error ? error.message : String(error) },
			};
		} finally {
			busy = false;
			publish();
		}
	}

	async function syncStream(statusValue?: StreamStatus): Promise<BridgeStopResult> {
		const next = isStreamStatus(statusValue) ? statusValue : safeStreamStatus(options);
		if (next !== "live") return stop();
		publish();
		const state = safeGetState(runtime);
		return { ok: true, cancelled: false, state };
	}

	async function bargeIn(): Promise<BridgeStopResult> {
		if (typeof runtime.bargeIn !== "function") return stop();
		try {
			const result = await runtime.bargeIn();
			const state = safeGetState(runtime);
			publish();
			if (isObject(result) && result.ok === false) {
				return {
					ok: false,
					cancelled: false,
					state,
					...(errorOf(result.error) !== undefined ? { error: errorOf(result.error) } : {}),
				};
			}
			return { ok: true, cancelled: true, state };
		} catch (error) {
			return {
				ok: false,
				cancelled: false,
				state: safeGetState(runtime),
				error: { code: "adapter_error", message: error instanceof Error ? error.message : String(error) },
			};
		}
	}

	return {
		speak,
		stop,
		syncStream,
		bargeIn,
		getStatus: status,
	};
}
