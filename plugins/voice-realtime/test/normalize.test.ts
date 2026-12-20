import { describe, expect, test } from "bun:test";
import {
	cleanVoiceText,
	isVoiceNormalizationError,
	normalizeAudioChunk,
	normalizeAudioFormat,
	normalizeTranscript,
	VoiceNormalizationError,
} from "../src/normalize.ts";

function captureError(run: () => unknown): VoiceNormalizationError {
	try {
		run();
	} catch (error) {
		if (isVoiceNormalizationError(error)) return error;
		throw error;
	}
	throw new Error("expected normalization error");
}

describe("normalizeAudioChunk", () => {
	test("normalizes padded, whitespace-separated and unpadded base64", () => {
		expect(normalizeAudioChunk("AQIDBA==")).toEqual({
			data: "AQIDBA==",
			byteLength: 4,
			format: "pcm16",
			sampleRate: 24000,
			channels: 1,
			sequence: 0,
			final: false,
		});
		expect(normalizeAudioChunk(" AQID BA ").data).toBe("AQIDBA==");
		expect(normalizeAudioChunk("AQIDBA").byteLength).toBe(4);
	});

	test("parses base64 data URIs and their MIME format", () => {
		const chunk = normalizeAudioChunk("data:audio/wav;base64,UklGRg==");
		expect(chunk.format).toBe("wav");
		expect(chunk.byteLength).toBe(4);
		expect(chunk.data).toBe("UklGRg==");
	});

	test("accepts Uint8Array, ArrayBuffer and DataView views", () => {
		const bytes = new Uint8Array([1, 2, 3, 4]);
		expect(normalizeAudioChunk(bytes).data).toBe("AQIDBA==");
		expect(normalizeAudioChunk(bytes.buffer).byteLength).toBe(4);
		const padded = new Uint8Array([9, 1, 2, 3, 4, 9]);
		const view = new DataView(padded.buffer, 1, 4);
		expect(normalizeAudioChunk(view).data).toBe("AQIDBA==");
	});

	test("reads object fields and aliases", () => {
		const chunk = normalizeAudioChunk({
			data: "AQIDBA==",
			format: "linear16",
			sample_rate: 16000,
			channelCount: 2,
			sequence: 3,
			isFinal: true,
			timestamp_ms: 250,
		});
		expect(chunk).toEqual({
			data: "AQIDBA==",
			byteLength: 4,
			format: "pcm16",
			sampleRate: 16000,
			channels: 2,
			sequence: 3,
			final: true,
			timestampMs: 250,
		});
		expect(normalizeAudioChunk({ bytes: new Uint8Array([1, 2]), format: "opus" }).format).toBe("opus");
	});

	test("applies defaults for missing fields", () => {
		const chunk = normalizeAudioChunk(new Uint8Array([1, 2, 3, 4]), {
			format: "wav",
			sampleRate: 48000,
			channels: 2,
			sequence: 5,
			final: true,
		});
		expect(chunk).toMatchObject({
			format: "wav",
			sampleRate: 48000,
			channels: 2,
			sequence: 5,
			final: true,
		});
	});

	test("rejects malformed audio chunks", () => {
		for (const input of [
			"not base64!",
			"",
			"   ",
			"data:audio/wav,hello",
			"data:;base64,",
			"AB=",
			new Uint8Array([]),
			new Uint8Array([1, 2, 3]),
			42,
			[],
			null,
			undefined,
		]) {
			const error = captureError(() => normalizeAudioChunk(input));
			expect(error.code).toBe("malformed_audio_chunk");
		}
	});

	test("rejects missing data, unsupported formats and bad metadata", () => {
		expect(captureError(() => normalizeAudioChunk({ format: "pcm16" })).code).toBe("malformed_audio_chunk");
		expect(captureError(() => normalizeAudioChunk({ data: "AQIDBA==", format: "flac" })).code).toBe(
			"unsupported_audio_format",
		);
		expect(captureError(() => normalizeAudioChunk({ data: "AQIDBA==", sampleRate: 0 })).code).toBe(
			"malformed_audio_chunk",
		);
		expect(captureError(() => normalizeAudioChunk({ data: "AQIDBA==", channels: 99 })).code).toBe(
			"malformed_audio_chunk",
		);
		expect(captureError(() => normalizeAudioChunk({ data: "AQIDBA==", sequence: -1 })).code).toBe(
			"malformed_audio_chunk",
		);
		expect(captureError(() => normalizeAudioChunk({ data: "AQIDBA==", final: "yes" })).code).toBe(
			"malformed_audio_chunk",
		);
		expect(
			captureError(() => normalizeAudioChunk({ data: "AQIDBA==", final: true, isFinal: false })).code,
		).toBe("malformed_audio_chunk");
		expect(captureError(() => normalizeAudioChunk({ data: "AQIDBA==", timestampMs: -1 })).code).toBe(
			"malformed_audio_chunk",
		);
	});

	test("normalizes format aliases consistently", () => {
		expect(normalizeAudioFormat("audio/x-wav")).toBe("wav");
		expect(normalizeAudioFormat("mpeg")).toBe("mp3");
		expect(normalizeAudioFormat("audio/ogg")).toBe("opus");
		expect(normalizeAudioFormat(undefined)).toBe("pcm16");
		expect(captureError(() => normalizeAudioFormat("flac")).code).toBe("unsupported_audio_format");
	});
});

describe("normalizeTranscript", () => {
	test("normalizes strings, whitespace and control characters", () => {
		expect(normalizeTranscript("  hello \n world  ")).toEqual({ text: "hello world", final: true });
		expect(normalizeTranscript("partial", { final: false })).toEqual({ text: "partial", final: false });
		expect(cleanVoiceText("a\u0000 b\tc")).toBe("a b c");
	});

	test("reads structured transcript fields and aliases", () => {
		expect(
			normalizeTranscript({
				transcript: "  hi  ",
				isFinal: false,
				confidence: 0.75,
				language: "en-US",
				speaker: " spk-1 ",
				timestamp_ms: 1200,
			}),
		).toEqual({
			text: "hi",
			final: false,
			confidence: 0.75,
			language: "en-US",
			speaker: "spk-1",
			timestampMs: 1200,
		});
		expect(normalizeTranscript({ text: "x" }, { language: "zh-CN" }).language).toBe("zh-CN");
		expect(normalizeTranscript({ text: "x", final: false, isFinal: false }).final).toBe(false);
	});

	test("rejects malformed transcripts", () => {
		expect(captureError(() => normalizeTranscript(undefined)).code).toBe("malformed_transcript");
		expect(captureError(() => normalizeTranscript(42)).code).toBe("malformed_transcript");
		expect(captureError(() => normalizeTranscript({ text: 5 })).code).toBe("malformed_transcript");
		expect(captureError(() => normalizeTranscript({ text: "   " })).code).toBe("empty_transcript");
		expect(captureError(() => normalizeTranscript("")).code).toBe("empty_transcript");
		expect(captureError(() => normalizeTranscript({ text: "x", confidence: 1.5 })).code).toBe(
			"malformed_transcript",
		);
		expect(captureError(() => normalizeTranscript({ text: "x", confidence: Number.NaN })).code).toBe(
			"malformed_transcript",
		);
		expect(
			captureError(() => normalizeTranscript({ text: "x", final: true, isFinal: false })).code,
		).toBe("malformed_transcript");
		expect(captureError(() => normalizeTranscript({ text: "x", language: "bad language!" })).code).toBe(
			"malformed_transcript",
		);
		expect(captureError(() => normalizeTranscript({ text: "x", speaker: "  " })).code).toBe(
			"malformed_transcript",
		);
		expect(captureError(() => normalizeTranscript({ text: "x", timestampMs: -5 })).code).toBe(
			"malformed_transcript",
		);
	});
});
