import { describe, expect, test } from "bun:test";
import {
	hostModelsRoleResolver,
	isExternalProvider,
	planSttRequest,
	planTtsRequest,
	resolveSpeechRole,
	roleSelectorFor,
	sanitizeRoleBinding,
} from "../src/planning.ts";
import type {
	HostModelQuery,
	HostRoleResolver,
	SpeechRoleBinding,
	SpeechRoleName,
	SttPlanInput,
	TtsPlanInput,
} from "../src/types.ts";
import { externalRoles, localRoles } from "./support/helpers.ts";

describe("speech role resolution", () => {
	test("resolves @speech and @dictation through the Host model query", () => {
		const seen: string[] = [];
		const models: HostModelQuery = {
			resolve(spec) {
				seen.push(spec);
				if (spec === "@speech") return { provider: "local", id: "phonon" };
				if (spec === "@dictation") return { provider: "openai", model: "whisper-1" };
				return undefined;
			},
		};
		const resolver = hostModelsRoleResolver(models);
		expect(resolver("speech")).toEqual({
			role: "speech",
			selector: "@speech",
			provider: "local",
			model: "phonon",
			external: false,
		});
		expect(resolver("dictation")).toEqual({
			role: "dictation",
			selector: "@dictation",
			provider: "openai",
			model: "whisper-1",
			external: true,
		});
		expect(seen).toEqual(["@speech", "@dictation"]);
		expect(roleSelectorFor("speech")).toBe("@speech");
		expect(isExternalProvider("local")).toBe(false);
		expect(isExternalProvider("local/foo")).toBe(false);
		expect(isExternalProvider("openai")).toBe(true);
	});

	test("honors explicit external flags and rejects incomplete resolutions", () => {
		const models: HostModelQuery = {
			resolve(spec) {
				if (spec === "@speech") return { provider: "openai", id: "cloud", external: false };
				if (spec === "@dictation") return { provider: "local" };
				return undefined;
			},
		};
		const resolver = hostModelsRoleResolver(models);
		expect(resolver("speech")?.external).toBe(false);
		expect(resolver("dictation")).toBeUndefined();
		expect(hostModelsRoleResolver(undefined)("speech")).toBeUndefined();

		const throwing: HostModelQuery = {
			resolve() {
				throw new Error("registry offline");
			},
		};
		expect(hostModelsRoleResolver(throwing)("speech")).toBeUndefined();
	});

	test("bindings missing external fail closed and mismatched roles are rejected", () => {
		const missingExternal = {
			role: "speech",
			selector: "@speech",
			provider: "custom",
			model: "voice",
		} as unknown as SpeechRoleBinding;
		const sanitized = sanitizeRoleBinding("speech", missingExternal);
		expect(sanitized?.external).toBe(true);
		expect(sanitized?.selector).toBe("@speech");

		const mismatched = { ...localRoles.speech, role: "dictation" } as unknown as SpeechRoleBinding;
		expect(sanitizeRoleBinding("speech", mismatched)).toBeUndefined();
		expect(resolveSpeechRole("speech", mismatched).available).toBe(false);

		const noSelector = {
			role: "speech",
			provider: "local",
			model: "m",
			external: false,
		} as unknown as SpeechRoleBinding;
		expect(sanitizeRoleBinding("speech", noSelector)?.selector).toBe("@speech");
	});

	test("resolveSpeechRole handles bindings, callbacks, throws and missing sources", () => {
		expect(resolveSpeechRole("speech", localRoles.speech)).toEqual({
			available: true,
			binding: localRoles.speech,
		});
		const seen: SpeechRoleName[] = [];
		const resolver: HostRoleResolver = (role) => {
			seen.push(role);
			return role === "speech" ? localRoles.speech : undefined;
		};
		expect(resolveSpeechRole("speech", resolver).available).toBe(true);
		expect(resolveSpeechRole("dictation", resolver)).toMatchObject({
			available: false,
			role: "dictation",
			selector: "@dictation",
		});
		expect(seen).toEqual(["speech", "dictation"]);

		expect(resolveSpeechRole("speech", undefined)).toMatchObject({
			available: false,
			role: "speech",
			selector: "@speech",
		});
		const throwing: HostRoleResolver = () => {
			throw new Error("boom");
		};
		expect(resolveSpeechRole("speech", throwing)).toMatchObject({ available: false, reason: "boom" });
	});
});

function expectPlanError(
	result: { ok: true } | { ok: false; error: { code: string } },
	code: string,
): void {
	if (result.ok) throw new Error(`expected plan error ${code}`);
	expect(result.error.code).toBe(code);
}

describe("TTS request planning", () => {
	test("builds a local speech plan with safe defaults", () => {
		const result = planTtsRequest({ text: "  hello   world " }, localRoles.speech);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.plan).toEqual({
			kind: "tts",
			role: "speech",
			selector: "@speech",
			provider: "local",
			model: "phonon-test",
			external: false,
			text: "hello world",
			format: "pcm16",
			sampleRate: 24000,
			requiredPermissions: ["audio-device"],
		});
		expect("voice" in result.plan).toBe(false);
		expect("speed" in result.plan).toBe(false);
		expect("language" in result.plan).toBe(false);
	});

	test("validates and forwards voice, format, sampleRate, speed and language", () => {
		const result = planTtsRequest(
			{
				text: "hi",
				voice: "  harper ",
				format: "audio/x-wav",
				sampleRate: 44100,
				speed: 1.25,
				language: "en-US",
			},
			localRoles.speech,
		);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.plan).toMatchObject({
			text: "hi",
			voice: "harper",
			format: "wav",
			sampleRate: 44100,
			speed: 1.25,
			language: "en-US",
		});
	});

	test("external speech roles additionally require external-send", () => {
		const result = planTtsRequest({ text: "hello" }, externalRoles.speech);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.plan.external).toBe(true);
		expect(result.plan.requiredPermissions).toEqual(["audio-device", "external-send"]);
	});

	test("accepts a callback role resolver and fails when the role is unavailable", () => {
		const seen: SpeechRoleName[] = [];
		const resolver: HostRoleResolver = (role) => {
			seen.push(role);
			return localRoles.speech;
		};
		expect(planTtsRequest({ text: "hello" }, resolver).ok).toBe(true);
		expect(seen).toEqual(["speech"]);

		const missing = planTtsRequest({ text: "hello" }, () => undefined);
		expectPlanError(missing, "role_unavailable");
		if (!missing.ok) expect(missing.error.role).toBe("speech");
	});

	test("rejects empty/invalid text and option values", () => {
		expectPlanError(planTtsRequest({ text: "   " }, localRoles.speech), "empty_text");
		expectPlanError(planTtsRequest({ text: 5 } as unknown as TtsPlanInput, localRoles.speech), "invalid_text");
		expectPlanError(
			planTtsRequest({ text: "hi", format: "flac" }, localRoles.speech),
			"unsupported_audio_format",
		);
		expectPlanError(
			planTtsRequest({ text: "hi", sampleRate: 44100.5 }, localRoles.speech),
			"invalid_sample_rate",
		);
		expectPlanError(planTtsRequest({ text: "hi", speed: 3 }, localRoles.speech), "invalid_speed");
		expectPlanError(planTtsRequest({ text: "hi", voice: "  " }, localRoles.speech), "invalid_voice");
		expectPlanError(planTtsRequest({ text: "hi", language: "en US" }, localRoles.speech), "invalid_language");
	});
});

describe("STT request planning", () => {
	test("normalizes audio and derives permissions from capture source and role", () => {
		const microphone = planSttRequest({ audio: "AQIDBA==", capture: "microphone" }, localRoles.dictation);
		expect(microphone.ok).toBe(true);
		if (!microphone.ok) return;
		expect(microphone.plan).toMatchObject({
			kind: "stt",
			role: "dictation",
			selector: "@dictation",
			provider: "local",
			model: "fluid-test",
			external: false,
			capture: "microphone",
			requiredPermissions: ["microphone"],
			audio: {
				data: "AQIDBA==",
				byteLength: 4,
				format: "pcm16",
				sampleRate: 24000,
				channels: 1,
			},
		});

		const provided = planSttRequest({ audio: "AQIDBA==" }, localRoles.dictation);
		expect(provided.ok).toBe(true);
		if (!provided.ok) return;
		expect(provided.plan.capture).toBe("provided");
		expect(provided.plan.requiredPermissions).toEqual([]);

		const external = planSttRequest(
			{ audio: "AQIDBA==", capture: "microphone" },
			externalRoles.dictation,
		);
		expect(external.ok).toBe(true);
		if (!external.ok) return;
		expect(external.plan.requiredPermissions).toEqual(["microphone", "external-send"]);

		const externalProvided = planSttRequest({ audio: "AQIDBA==" }, externalRoles.dictation);
		expect(externalProvided.ok).toBe(true);
		if (!externalProvided.ok) return;
		expect(externalProvided.plan.requiredPermissions).toEqual(["external-send"]);
	});

	test("forwards format defaults, language and prompt", () => {
		const result = planSttRequest(
			{
				audio: "data:audio/wav;base64,UklGRg==",
				format: "wav",
				sampleRate: 16000,
				channels: 1,
				language: "zh-CN",
				prompt: "  context  ",
			},
			localRoles.dictation,
		);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.plan.audio.format).toBe("wav");
		expect(result.plan.audio.sampleRate).toBe(16000);
		expect(result.plan.language).toBe("zh-CN");
		expect(result.plan.prompt).toBe("context");
	});

	test("accepts a callback role resolver and reports role_unavailable", () => {
		const seen: SpeechRoleName[] = [];
		const resolver: HostRoleResolver = (role) => {
			seen.push(role);
			return localRoles.dictation;
		};
		expect(planSttRequest({ audio: "AQIDBA==" }, resolver).ok).toBe(true);
		expect(seen).toEqual(["dictation"]);

		const missing = planSttRequest({ audio: "AQIDBA==" }, () => undefined);
		expectPlanError(missing, "role_unavailable");
		if (!missing.ok) expect(missing.error.role).toBe("dictation");
	});

	test("rejects malformed audio, capture sources and options", () => {
		expectPlanError(planSttRequest({ audio: "not base64!" }, localRoles.dictation), "malformed_audio_chunk");
		expectPlanError(
			planSttRequest({ audio: new Uint8Array([1, 2, 3]) }, localRoles.dictation),
			"malformed_audio_chunk",
		);
		expectPlanError(
			planSttRequest({ audio: "AQIDBA==", format: "flac" }, localRoles.dictation),
			"unsupported_audio_format",
		);
		expectPlanError(
			planSttRequest({ audio: "AQIDBA==", sampleRate: 100 }, localRoles.dictation),
			"invalid_sample_rate",
		);
		expectPlanError(
			planSttRequest({ audio: "AQIDBA==", channels: 0 }, localRoles.dictation),
			"invalid_channels",
		);
		expectPlanError(
			planSttRequest({ audio: "AQIDBA==", language: "bad language" }, localRoles.dictation),
			"invalid_language",
		);
		expectPlanError(
			planSttRequest({ audio: "AQIDBA==", prompt: "   " }, localRoles.dictation),
			"invalid_prompt",
		);
		expectPlanError(
			planSttRequest({ audio: "AQIDBA==", capture: "file" } as unknown as SttPlanInput, localRoles.dictation),
			"invalid_capture",
		);
		expectPlanError(planSttRequest(null as unknown as SttPlanInput, localRoles.dictation), "invalid_request");
	});
});
