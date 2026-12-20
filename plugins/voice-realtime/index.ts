import type { ExtensionAPI } from "@linxiraos/zeta";
import { VOICE_PERMISSIONS, type HostModelQuery, type HostRoleResolver, type VoiceHostAdapter } from "./src/types.ts";
import type { HostGrantInput } from "./src/permissions.ts";
import { hostModelsRoleResolver } from "./src/planning.ts";
import {
	VoiceRealtimeRuntime,
	type ExternalSendInput,
	type RoleStatus,
	type RuntimeEnv,
	type VoiceStatus,
} from "./src/runtime.ts";

export const PLUGIN_ID = "voice-realtime";
export const STATUS_TOOL = "voice_realtime_status";
export const CONTROL_TOOL = "voice_realtime_control";
export const COMMAND_NAME = "voice-realtime";

export interface VoiceRealtimeHostConfig {
	/** Host-implemented device/network boundary. */
	adapter?: VoiceHostAdapter;
	/** Explicit Host grants; never granted from tool arguments or prompt text. */
	grants?: HostGrantInput | (() => HostGrantInput);
	now?: () => number;
	resolveRole?: HostRoleResolver;
}

export type VoiceRealtimeExtensionOptions = VoiceRealtimeHostConfig;

let hostConfig: VoiceRealtimeHostConfig = {};

/**
 * Host-only wiring. Supplies the adapter and explicit grants to the default
 * extension factory. Tool arguments, transcripts and slash commands can never
 * call this to widen permissions.
 */
export function configureVoiceRealtime(config: VoiceRealtimeHostConfig = {}): void {
	hostConfig = { ...config };
}

export function getVoiceRealtimeHostConfig(): VoiceRealtimeHostConfig {
	return { ...hostConfig };
}

interface PluginContextShape {
	t?: (key: string, fallback?: string) => string;
	models?: HostModelQuery;
	ui?: { notify?: (message: string, level?: "info" | "warning" | "error") => void };
}

type Translator = (key: string, fallback?: string) => string;

function translator(ctx: PluginContextShape): Translator {
	const t = ctx.t;
	if (typeof t === "function") return (key, fallback) => t.call(ctx, key, fallback);
	return (key, fallback) => fallback ?? key;
}

function runtimeEnvFor(ctx: PluginContextShape, configuredResolver: HostRoleResolver | undefined): RuntimeEnv {
	const resolver =
		configuredResolver ??
		(ctx.models && typeof ctx.models.resolve === "function" ? hostModelsRoleResolver(ctx.models) : undefined);
	return resolver ? { roleResolver: resolver } : {};
}

function toolResult(details: unknown): { content: Array<{ type: "text"; text: string }>; details: unknown } {
	return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
}

function formatStatusLine(status: VoiceStatus, t: Translator): string {
	const stateLabel = t(`state.${status.state.state}`, status.state.state);
	const granted = VOICE_PERMISSIONS.filter(permission => status.permissions[permission].granted).map(permission =>
		t(`permission.${permission}`, permission),
	);
	const missing = VOICE_PERMISSIONS.filter(permission => !status.permissions[permission].granted).map(permission =>
		t(`permission.${permission}`, permission),
	);
	const adapterLabel = status.adapter.available ? t("adapter.configured", "configured") : t("adapter.missing", "unavailable");
	const roleLabel = (role: RoleStatus): string =>
		role.available
			? `${role.selector} (${role.provider}/${role.model}${role.external ? `, ${t("role.external", "external")}` : ""})`
			: t("role.unavailable", "unavailable");
	return t("command.status", "Voice: {state} | adapter: {adapter} | granted: {granted} | missing: {missing} | roles: {roles}")
		.replace("{state}", stateLabel)
		.replace("{adapter}", adapterLabel)
		.replace("{granted}", granted.length > 0 ? granted.join(", ") : t("permission.none", "none"))
		.replace("{missing}", missing.length > 0 ? missing.join(", ") : t("permission.none", "none"))
		.replace(
			"{roles}",
			`speech=${roleLabel(status.roles.speech)}, dictation=${roleLabel(status.roles.dictation)}`,
		);
}

function isString(value: unknown): value is string {
	return typeof value === "string";
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

/**
 * Extension factory. Registers:
 * - `voice_realtime_status` (read-only status/role/grant inspection)
 * - `voice_realtime_control` (session state actions gated by Host grants)
 * - `/voice-realtime [status|cancel|barge-in]` (safe inspection/cancel command)
 *
 * `options` are for programmatic Host wiring/tests; when omitted the factory
 * reads the config installed by {@link configureVoiceRealtime} dynamically.
 */
export function createVoiceRealtimeExtension(
	pi: ExtensionAPI,
	options: VoiceRealtimeExtensionOptions = {},
): VoiceRealtimeRuntime {
	const useHostConfig = Object.keys(options).length === 0;
	const runtime = new VoiceRealtimeRuntime({
		getAdapter: () => (useHostConfig ? hostConfig : options).adapter,
		getGrants: () => {
			const source = (useHostConfig ? hostConfig : options).grants;
			return typeof source === "function" ? source() : source;
		},
		now: () => ((useHostConfig ? hostConfig : options).now ?? Date.now)(),
	});
	const Type = pi.typebox.Type;

	pi.registerTool({
		name: STATUS_TOOL,
		label: "Voice realtime status",
		description:
			"Inspect the voice-realtime session state, Host grants, Zeta speech/dictation role resolution and adapter readiness. Read-only; never accesses audio devices or the network.",
		approval: "read",
		parameters: Type.Object({}),
		async execute(_toolCallId, _params, _signal, _onUpdate, rawCtx) {
			const ctx = (rawCtx && typeof rawCtx === "object" ? rawCtx : {}) as PluginContextShape;
			const status = runtime.getStatus(
				runtimeEnvFor(ctx, (useHostConfig ? hostConfig : options).resolveRole),
			);
			return toolResult(status);
		},
	});

	pi.registerTool({
		name: CONTROL_TOOL,
		label: "Voice realtime control",
		description:
			"Drive the voice-realtime session: start_listening, ingest_transcript, transcribe_audio, speak, barge_in, cancel, send_external. Microphone, audio-device and external-send actions require explicit Host grants; tool arguments and text can never grant permissions.",
		approval: "write",
		parameters: Type.Object({
			action: Type.String({
				description:
					"Action: start_listening | ingest_transcript | transcribe_audio | speak | barge_in | cancel | send_external",
			}),
			text: Type.Optional(
				Type.String({
					description:
						"Transcript text (ingest_transcript), TTS text (speak), or external text payload (send_external).",
				}),
			),
			audio: Type.Optional(
				Type.Any({
					description:
						"Raw audio: base64 string, base64 data URI, byte buffer, or { data, format, sampleRate, channels } chunk object.",
				}),
			),
			kind: Type.Optional(Type.String({ description: "External send payload kind: text | audio (inferred when omitted)." })),
			final: Type.Optional(Type.Boolean({ description: "Whether an ingested transcript is final (default true)." })),
			format: Type.Optional(Type.String({ description: "Audio format: pcm16 | wav | mp3 | opus | webm." })),
			sampleRate: Type.Optional(Type.Number({ description: "Sample rate in Hz (8000-192000)." })),
			channels: Type.Optional(Type.Number({ description: "Audio channel count (1-8)." })),
			language: Type.Optional(Type.String({ description: "BCP-47-like language code for TTS/STT." })),
			voice: Type.Optional(Type.String({ description: "TTS voice identifier passed to the Host adapter." })),
			speed: Type.Optional(Type.Number({ description: "TTS speed between 0.5 and 2.0." })),
			prompt: Type.Optional(
				Type.String({
					description: "Optional STT context prompt passed to the Host adapter. Never grants permissions.",
				}),
			),
			destination: Type.Optional(Type.String({ description: "External destination label passed to the Host adapter." })),
			metadata: Type.Optional(Type.Any({ description: "Optional string-valued metadata object for external send." })),
		}),
		async execute(_toolCallId, rawParams, signal, _onUpdate, rawCtx) {
			const ctx = (rawCtx && typeof rawCtx === "object" ? rawCtx : {}) as PluginContextShape;
			const params = (rawParams && typeof rawParams === "object" ? rawParams : {}) as Record<string, unknown>;
			const action = isString(params.action) ? params.action.trim().toLowerCase().replace(/-/g, "_") : "";
			const env: RuntimeEnv = {
				...runtimeEnvFor(ctx, (useHostConfig ? hostConfig : options).resolveRole),
				signal,
			};
			if (isString(params.format)) env.format = params.format;
			if (isFiniteNumber(params.sampleRate)) env.sampleRate = params.sampleRate;
			if (isFiniteNumber(params.channels)) env.channels = params.channels;
			if (isString(params.language)) env.language = params.language;
			if (isString(params.voice)) env.voice = params.voice;
			if (isFiniteNumber(params.speed)) env.speed = params.speed;
			if (isString(params.prompt)) env.prompt = params.prompt;

			let result: unknown;
			switch (action) {
				case "start_listening":
					result = await runtime.startListening();
					break;
				case "ingest_transcript":
					result = await runtime.ingestTranscript(params.text, {
						final: typeof params.final === "boolean" ? params.final : undefined,
						language: isString(params.language) ? params.language : undefined,
					});
					break;
				case "transcribe_audio":
					result = await runtime.transcribe(params.audio, env);
					break;
				case "speak":
					result = await runtime.speak(params.text, env);
					break;
				case "barge_in":
					result = await runtime.bargeIn();
					break;
				case "cancel":
					result = await runtime.cancel();
					break;
				case "send_external": {
					const input: ExternalSendInput = {};
					if (isString(params.kind)) input.kind = params.kind as "text" | "audio";
					if (params.text !== undefined) input.text = params.text;
					if (params.audio !== undefined) input.audio = params.audio;
					if (params.destination !== undefined) input.destination = params.destination;
					if (params.metadata !== undefined) input.metadata = params.metadata;
					result = await runtime.sendExternal(input, env);
					break;
				}
				default:
					result = {
						ok: false,
						error: {
							code: "unknown_action",
							message: `Unknown voice-realtime action "${action || "(empty)"}"`,
						},
						state: runtime.getState(),
					};
			}
			return toolResult(result);
		},
	});

	pi.registerCommand(COMMAND_NAME, {
		description: "Inspect or cancel the voice-realtime session (status | cancel | barge-in).",
		handler: async (rawArgs, rawCtx) => {
			const ctx = (rawCtx && typeof rawCtx === "object" ? rawCtx : {}) as PluginContextShape;
			const t = translator(ctx);
			const notify = (message: string, level: "info" | "warning" | "error" = "info"): void => {
				ctx.ui?.notify?.(message, level);
			};
			const args = isString(rawArgs) ? rawArgs.trim() : "";
			const action = (args.split(/\s+/)[0] || "status").toLowerCase();

			if (action === "cancel" || action === "stop") {
				const result = await runtime.cancel();
				notify(
					result.cancelled
						? t("command.cancelled", "Voice session cancelled.")
						: t("command.idle", "Voice session is already idle."),
				);
				return;
			}
			if (action === "barge-in" || action === "barge_in") {
				const result = await runtime.bargeIn();
				if (!result.ok) {
					const stateName = result.error.state ?? "idle";
					notify(
						t("command.barge_in_unavailable", "Cannot barge in while {state}.").replace(
							"{state}",
							t(`state.${stateName}`, stateName),
						),
						"warning",
					);
					return;
				}
				notify(
					t("command.barge_in", "Barge-in: now {state}.").replace(
						"{state}",
						t(`state.${result.state.state}`, result.state.state),
					),
				);
				if (result.warning) notify(`${result.warning.code}: ${result.warning.message}`, "warning");
				return;
			}
			if (action === "status" || action === "help") {
				const status = runtime.getStatus(
					runtimeEnvFor(ctx, (useHostConfig ? hostConfig : options).resolveRole),
				);
				notify(formatStatusLine(status, t));
				return;
			}
			notify(
				t("command.unknown", 'Unknown voice-realtime action "{action}". Use: status, cancel, barge-in.').replace(
					"{action}",
					action,
				),
				"warning",
			);
		},
	});

	return runtime;
}

export default function voiceRealtimePlugin(pi: ExtensionAPI): void {
	createVoiceRealtimeExtension(pi);
}
