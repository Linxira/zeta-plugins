import {
	AUDIO_FORMATS,
	type AudioFormat,
	type NormalizedAudioChunk,
	type NormalizedTranscript,
} from "./types.ts";

export const DEFAULT_AUDIO_FORMAT: AudioFormat = "pcm16";
export const DEFAULT_SAMPLE_RATE = 24000;
export const DEFAULT_CHANNELS = 1;
export const MIN_SAMPLE_RATE = 8000;
export const MAX_SAMPLE_RATE = 192000;
export const MIN_CHANNELS = 1;
export const MAX_CHANNELS = 8;

export type NormalizationErrorCode =
	| "malformed_audio_chunk"
	| "unsupported_audio_format"
	| "malformed_transcript"
	| "empty_transcript";

export class VoiceNormalizationError extends Error {
	readonly code: NormalizationErrorCode;

	constructor(code: NormalizationErrorCode, message: string) {
		super(message);
		this.name = "VoiceNormalizationError";
		this.code = code;
	}
}

export function isVoiceNormalizationError(value: unknown): value is VoiceNormalizationError {
	return value instanceof VoiceNormalizationError;
}

const FORMAT_ALIASES: Record<string, AudioFormat> = {
	pcm: "pcm16",
	pcm16: "pcm16",
	pcm16le: "pcm16",
	pcm_s16le: "pcm16",
	linear16: "pcm16",
	l16: "pcm16",
	"audio/pcm": "pcm16",
	"audio/l16": "pcm16",
	wav: "wav",
	wave: "wav",
	"audio/wav": "wav",
	"audio/x-wav": "wav",
	"audio/wave": "wav",
	mp3: "mp3",
	mpeg: "mp3",
	"audio/mpeg": "mp3",
	"audio/mp3": "mp3",
	opus: "opus",
	ogg: "opus",
	"audio/opus": "opus",
	"audio/ogg": "opus",
	webm: "webm",
	"audio/webm": "webm",
};

export function normalizeAudioFormat(value: unknown, fallback: AudioFormat = DEFAULT_AUDIO_FORMAT): AudioFormat {
	if (value === undefined || value === null) return fallback;
	if (typeof value !== "string") {
		throw new VoiceNormalizationError("unsupported_audio_format", "Audio format must be a string");
	}
	const normalized = value.trim().toLowerCase();
	if (!normalized) {
		throw new VoiceNormalizationError("unsupported_audio_format", "Audio format must not be empty");
	}
	const mapped = FORMAT_ALIASES[normalized];
	if (!mapped) {
		throw new VoiceNormalizationError(
			"unsupported_audio_format",
			`Unsupported audio format "${value}"; expected one of ${AUDIO_FORMATS.join(", ")}`,
		);
	}
	return mapped;
}

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_LOOKUP: Int16Array = (() => {
	const table = new Int16Array(128).fill(-1);
	for (let i = 0; i < BASE64_ALPHABET.length; i++) {
		table[BASE64_ALPHABET.charCodeAt(i)] = i;
	}
	return table;
})();

function decodeBase64(value: string): Uint8Array {
	const compact = value.replace(/\s+/g, "");
	if (!compact) {
		throw new VoiceNormalizationError("malformed_audio_chunk", "Audio chunk is empty");
	}
	if (!/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) {
		throw new VoiceNormalizationError("malformed_audio_chunk", "Audio chunk is not valid base64");
	}
	const padding = compact.endsWith("==") ? 2 : compact.endsWith("=") ? 1 : 0;
	const body = padding > 0 ? compact.slice(0, -padding) : compact;
	if (padding > 0 && compact.length % 4 !== 0) {
		throw new VoiceNormalizationError("malformed_audio_chunk", "Padded base64 audio chunk has an invalid length");
	}
	if (body.length % 4 === 1) {
		throw new VoiceNormalizationError("malformed_audio_chunk", "Base64 audio chunk has an invalid length");
	}
	const bytes = new Uint8Array(Math.floor((body.length * 3) / 4));
	let byteIndex = 0;
	let buffer = 0;
	let bits = 0;
	for (let i = 0; i < body.length; i++) {
		const code = body.charCodeAt(i);
		const value6 = code < 128 ? BASE64_LOOKUP[code] ?? -1 : -1;
		if (value6 < 0) {
			throw new VoiceNormalizationError("malformed_audio_chunk", "Audio chunk is not valid base64");
		}
		buffer = (buffer << 6) | value6;
		bits += 6;
		if (bits >= 8) {
			bits -= 8;
			bytes[byteIndex++] = (buffer >> bits) & 0xff;
		}
	}
	if (byteIndex === 0) {
		throw new VoiceNormalizationError("malformed_audio_chunk", "Audio chunk is empty");
	}
	return byteIndex === bytes.length ? bytes : bytes.slice(0, byteIndex);
}

function encodeBase64(bytes: Uint8Array): string {
	let output = "";
	for (let i = 0; i < bytes.length; i += 3) {
		const b0 = bytes[i] ?? 0;
		const b1 = bytes[i + 1] ?? 0;
		const b2 = bytes[i + 2] ?? 0;
		output += BASE64_ALPHABET[b0 >> 2];
		output += BASE64_ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)];
		output += i + 1 < bytes.length ? BASE64_ALPHABET[((b1 & 0x0f) << 2) | (b2 >> 6)] : "=";
		output += i + 2 < bytes.length ? BASE64_ALPHABET[b2 & 0x3f] : "=";
	}
	return output;
}

const DATA_URI_RE = /^data:([^,]*);base64,([\s\S]*)$/i;

function isBinary(value: unknown): value is ArrayBuffer | ArrayBufferView {
	return value instanceof ArrayBuffer || ArrayBuffer.isView(value);
}

function binaryToBytes(value: ArrayBuffer | ArrayBufferView): Uint8Array {
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
}

function decodeAudioPayload(payload: unknown): { bytes: Uint8Array; mime?: string } {
	if (typeof payload === "string") {
		const trimmed = payload.trim();
		if (/^data:/i.test(trimmed)) {
			const match = DATA_URI_RE.exec(trimmed);
			if (!match) {
				throw new VoiceNormalizationError("malformed_audio_chunk", "Data URI must be base64-encoded audio");
			}
			const meta = match[1] ?? "";
			const mime = (meta.split(";")[0] ?? "").trim();
			const bytes = decodeBase64(match[2] ?? "");
			return mime ? { bytes, mime } : { bytes };
		}
		return { bytes: decodeBase64(trimmed) };
	}
	if (isBinary(payload)) {
		const bytes = binaryToBytes(payload);
		if (bytes.length === 0) {
			throw new VoiceNormalizationError("malformed_audio_chunk", "Audio chunk is empty");
		}
		return { bytes };
	}
	throw new VoiceNormalizationError(
		"malformed_audio_chunk",
		"Audio chunk data must be a base64 string or a binary buffer",
	);
}

export interface AudioChunkDefaults {
	format?: AudioFormat | string;
	sampleRate?: number;
	channels?: number;
	sequence?: number;
	final?: boolean;
}

function normalizeSampleRate(value: unknown, fallback: number): number {
	if (value === undefined || value === null) return fallback;
	if (typeof value !== "number" || !Number.isInteger(value) || value < MIN_SAMPLE_RATE || value > MAX_SAMPLE_RATE) {
		throw new VoiceNormalizationError(
			"malformed_audio_chunk",
			`sampleRate must be an integer between ${MIN_SAMPLE_RATE} and ${MAX_SAMPLE_RATE}`,
		);
	}
	return value;
}

function normalizeChannels(value: unknown, fallback: number): number {
	if (value === undefined || value === null) return fallback;
	if (typeof value !== "number" || !Number.isInteger(value) || value < MIN_CHANNELS || value > MAX_CHANNELS) {
		throw new VoiceNormalizationError(
			"malformed_audio_chunk",
			`channels must be an integer between ${MIN_CHANNELS} and ${MAX_CHANNELS}`,
		);
	}
	return value;
}

function normalizeSequence(value: unknown, fallback: number): number {
	if (value === undefined || value === null) return fallback;
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
		throw new VoiceNormalizationError("malformed_audio_chunk", "sequence must be a non-negative integer");
	}
	return value;
}

function normalizeTimestampMs(value: unknown): number | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		throw new VoiceNormalizationError("malformed_audio_chunk", "timestampMs must be a non-negative number");
	}
	return value;
}

/**
 * Normalize one raw audio chunk from a Host adapter into a canonical,
 * transport-neutral shape. Accepts base64 strings (including base64 data URIs),
 * binary buffers, or `{ data, format, sampleRate, channels, sequence, final }`.
 * Throws `VoiceNormalizationError` on malformed input.
 */
export function normalizeAudioChunk(input: unknown, defaults: AudioChunkDefaults = {}): NormalizedAudioChunk {
	let bytes: Uint8Array;
	let rawFormat: unknown = defaults.format;
	let rawSampleRate: unknown = defaults.sampleRate;
	let rawChannels: unknown = defaults.channels;
	let rawSequence: unknown = defaults.sequence;
	let rawFinal: unknown = defaults.final;
	let rawTimestamp: unknown;

	if (typeof input === "string" || isBinary(input)) {
		const decoded = decodeAudioPayload(input);
		bytes = decoded.bytes;
		rawFormat = decoded.mime ?? defaults.format;
	} else if (typeof input === "object" && input !== null && !Array.isArray(input)) {
		const record = input as Record<string, unknown>;
		const dataField = record.data ?? record.bytes ?? record.audio;
		if (dataField === undefined || dataField === null) {
			throw new VoiceNormalizationError("malformed_audio_chunk", "Audio chunk is missing data");
		}
		const formatField = record.format ?? record.mimeType ?? record.mime;
		const decoded = decodeAudioPayload(dataField);
		bytes = decoded.bytes;
		rawFormat = formatField ?? decoded.mime ?? defaults.format;
		rawSampleRate = record.sampleRate ?? record.sample_rate ?? defaults.sampleRate;
		rawChannels = record.channels ?? record.channelCount ?? defaults.channels;
		rawSequence = record.sequence ?? defaults.sequence;
		rawTimestamp = record.timestampMs ?? record.timestamp_ms;
		const hasFinal = record.final !== undefined;
		const hasIsFinal = record.isFinal !== undefined;
		if (hasFinal && typeof record.final !== "boolean") {
			throw new VoiceNormalizationError("malformed_audio_chunk", "final must be a boolean");
		}
		if (hasIsFinal && typeof record.isFinal !== "boolean") {
			throw new VoiceNormalizationError("malformed_audio_chunk", "isFinal must be a boolean");
		}
		if (hasFinal && hasIsFinal && record.final !== record.isFinal) {
			throw new VoiceNormalizationError("malformed_audio_chunk", "Conflicting final and isFinal flags");
		}
		if (hasFinal) rawFinal = record.final;
		else if (hasIsFinal) rawFinal = record.isFinal;
	} else {
		throw new VoiceNormalizationError(
			"malformed_audio_chunk",
			"Audio chunk must be base64 text, binary data, or an object with data",
		);
	}

	const format = normalizeAudioFormat(rawFormat, DEFAULT_AUDIO_FORMAT);
	const sampleRate = normalizeSampleRate(rawSampleRate, DEFAULT_SAMPLE_RATE);
	const channels = normalizeChannels(rawChannels, DEFAULT_CHANNELS);
	const sequence = normalizeSequence(rawSequence, 0);
	if (rawFinal !== undefined && typeof rawFinal !== "boolean") {
		throw new VoiceNormalizationError("malformed_audio_chunk", "final must be a boolean");
	}
	const final = rawFinal ?? false;
	const timestampMs = normalizeTimestampMs(rawTimestamp);

	if (format === "pcm16" && bytes.length % 2 !== 0) {
		throw new VoiceNormalizationError("malformed_audio_chunk", "PCM16 audio must contain an even number of bytes");
	}

	const chunk: NormalizedAudioChunk = {
		data: encodeBase64(bytes),
		byteLength: bytes.length,
		format,
		sampleRate,
		channels,
		sequence,
		final,
	};
	if (timestampMs !== undefined) chunk.timestampMs = timestampMs;
	return chunk;
}

export function isLanguageCode(value: string): boolean {
	return /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(value);
}

export interface TranscriptDefaults {
	final?: boolean;
	language?: string;
}

/** Strip control characters, collapse whitespace, and trim. */
export function cleanVoiceText(value: string): string {
	return value
		.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

function normalizeTranscriptLanguage(value: unknown): string | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "string") {
		throw new VoiceNormalizationError("malformed_transcript", "language must be a string");
	}
	const trimmed = value.trim();
	if (!trimmed || !isLanguageCode(trimmed)) {
		throw new VoiceNormalizationError("malformed_transcript", "language must be a BCP-47-like code such as en or zh-CN");
	}
	return trimmed;
}

/**
 * Normalize a raw transcript (streaming or final) into a canonical shape.
 * A plain string defaults to a final transcript unless `defaults.final` is false.
 * Throws `VoiceNormalizationError` on malformed input.
 */
export function normalizeTranscript(input: unknown, defaults: TranscriptDefaults = {}): NormalizedTranscript {
	let rawText: unknown;
	let rawFinal: unknown;
	let hasExplicitFinal = false;
	let rawLanguage: unknown = defaults.language;
	let rawConfidence: unknown;
	let rawSpeaker: unknown;
	let rawTimestamp: unknown;

	if (typeof input === "string") {
		rawText = input;
	} else if (typeof input === "object" && input !== null && !Array.isArray(input)) {
		const record = input as Record<string, unknown>;
		rawText = record.text ?? record.transcript;
		const hasFinal = record.final !== undefined;
		const hasIsFinal = record.isFinal !== undefined;
		if (hasFinal && typeof record.final !== "boolean") {
			throw new VoiceNormalizationError("malformed_transcript", "final must be a boolean");
		}
		if (hasIsFinal && typeof record.isFinal !== "boolean") {
			throw new VoiceNormalizationError("malformed_transcript", "isFinal must be a boolean");
		}
		if (hasFinal && hasIsFinal && record.final !== record.isFinal) {
			throw new VoiceNormalizationError("malformed_transcript", "Conflicting final and isFinal flags");
		}
		if (hasFinal || hasIsFinal) {
			rawFinal = hasFinal ? record.final : record.isFinal;
			hasExplicitFinal = true;
		}
		if (record.language !== undefined) rawLanguage = record.language;
		rawConfidence = record.confidence;
		rawSpeaker = record.speaker;
		rawTimestamp = record.timestampMs ?? record.timestamp_ms;
	} else {
		throw new VoiceNormalizationError("malformed_transcript", "Transcript must be a string or object");
	}

	if (typeof rawText !== "string") {
		throw new VoiceNormalizationError("malformed_transcript", "Transcript text must be a string");
	}
	const text = cleanVoiceText(rawText);
	if (!text) {
		throw new VoiceNormalizationError("empty_transcript", "Transcript text is empty");
	}

	let final: boolean;
	if (hasExplicitFinal) {
		final = rawFinal as boolean;
	} else if (defaults.final !== undefined) {
		if (typeof defaults.final !== "boolean") {
			throw new VoiceNormalizationError("malformed_transcript", "default final must be a boolean");
		}
		final = defaults.final;
	} else {
		final = true;
	}

	const language = normalizeTranscriptLanguage(rawLanguage);

	let confidence: number | undefined;
	if (rawConfidence !== undefined && rawConfidence !== null) {
		if (typeof rawConfidence !== "number" || !Number.isFinite(rawConfidence) || rawConfidence < 0 || rawConfidence > 1) {
			throw new VoiceNormalizationError("malformed_transcript", "confidence must be a number between 0 and 1");
		}
		confidence = rawConfidence;
	}

	let speaker: string | undefined;
	if (rawSpeaker !== undefined && rawSpeaker !== null) {
		if (typeof rawSpeaker !== "string" || !rawSpeaker.trim()) {
			throw new VoiceNormalizationError("malformed_transcript", "speaker must be a non-empty string");
		}
		speaker = rawSpeaker.trim();
	}

	let timestampMs: number | undefined;
	if (rawTimestamp !== undefined && rawTimestamp !== null) {
		if (typeof rawTimestamp !== "number" || !Number.isFinite(rawTimestamp) || rawTimestamp < 0) {
			throw new VoiceNormalizationError("malformed_transcript", "timestampMs must be a non-negative number");
		}
		timestampMs = rawTimestamp;
	}

	const transcript: NormalizedTranscript = { text, final };
	if (language !== undefined) transcript.language = language;
	if (confidence !== undefined) transcript.confidence = confidence;
	if (speaker !== undefined) transcript.speaker = speaker;
	if (timestampMs !== undefined) transcript.timestampMs = timestampMs;
	return transcript;
}
