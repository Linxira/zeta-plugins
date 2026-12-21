/**
 * Deterministic speech timelines for lip-sync and animation.
 *
 * `buildSpeechTimeline` never throws: unusable input returns a structured
 * error, while malformed optional fields degrade to warnings and safe
 * fallbacks. Timing is an original text estimate (CJK / ASCII character
 * budgets plus punctuation pauses); supplied visemes, words, pauses and
 * sentence ends are normalized and preserved instead of being re-derived.
 */

import { cleanVoiceText } from "./normalize.ts";

export const SPEECH_VISEMES = ["sil", "aa", "ih", "ou", "ee", "oh"] as const;
export type SpeechViseme = (typeof SPEECH_VISEMES)[number];

export interface SpeechVisemeEvent {
	atMs: number;
	viseme: SpeechViseme;
	weight?: number;
}

export interface SpeechWordTiming {
	text: string;
	startMs: number;
	endMs: number;
	emphasis?: number;
	pitch?: number;
}

export interface SpeechTimeRange {
	startMs: number;
	endMs: number;
}

export interface SpeechTimeline {
	text?: string;
	startMs: number;
	durationMs: number;
	visemes?: readonly SpeechVisemeEvent[];
	words?: readonly SpeechWordTiming[];
	pauses?: readonly SpeechTimeRange[];
	sentenceEnds?: readonly number[];
	audioEnvelope?: readonly number[];
	envelopeStepMs?: number;
}

export type BuildSpeechTimelineResult =
	| { ok: true; timeline: SpeechTimeline; estimated: boolean; warnings: string[] }
	| { ok: false; reason: string; errors: string[] };

export const MAX_SPEECH_TEXT_LENGTH = 4000;
export const MIN_SPEECH_DURATION_MS = 1;
export const MAX_SPEECH_DURATION_MS = 3_600_000;
export const MIN_ESTIMATED_DURATION_MS = 300;
export const MAX_ESTIMATED_DURATION_MS = 600_000;
export const MIN_SPEECH_SPEED = 0.5;
export const MAX_SPEECH_SPEED = 2;
export const MAX_SPEECH_VISEMES = 4096;
export const MAX_SPEECH_WORDS = 2048;
export const MAX_SPEECH_PAUSES = 64;
export const MAX_SPEECH_ENVELOPE_SAMPLES = 2048;
export const MIN_ENVELOPE_STEP_MS = 10;
export const MAX_ENVELOPE_STEP_MS = 2000;
export const DEFAULT_ENVELOPE_STEP_MS = 50;

const CJK_MS_PER_CHAR = 170;
const ASCII_MS_PER_CHAR = 55;
const PUNCTUATION_PAUSE_MS = 120;

const CJK_RANGES: ReadonlyArray<readonly [number, number]> = [
	[0x2e80, 0x2fff],
	[0x3040, 0x30ff],
	[0x31f0, 0x31ff],
	[0x3400, 0x4dbf],
	[0x4e00, 0x9fff],
	[0xac00, 0xd7af],
	[0xf900, 0xfaff],
	[0x20000, 0x2fa1f],
];

const CJK_VISEME_CYCLE: readonly SpeechViseme[] = ["aa", "ih", "ou", "ee", "oh"];

const VOWEL_VISEMES: Readonly<Record<string, SpeechViseme>> = {
	a: "aa",
	e: "ee",
	i: "ih",
	o: "oh",
	u: "ou",
	y: "ih",
};

const WHITESPACE_RE = /\s/u;
const PUNCTUATION_RE = /\p{P}/u;
const SENTENCE_END_RE = /[.!?。！？…‼⁉]/u;
const ASCII_LETTER_RE = /^[a-z]$/u;

type SpeechCharKind = "cjk" | "speech" | "space" | "punctuation";

interface SpeechCharUnit {
	readonly char: string;
	readonly kind: SpeechCharKind;
	readonly startUnit: number;
	readonly endUnit: number;
}

interface TimelineBounds {
	readonly startMs: number;
	readonly endMs: number;
	readonly durationMs: number;
	readonly totalUnits: number;
	readonly warnings: string[];
}

interface WordToken {
	readonly text: string;
	readonly startUnit: number;
	readonly endUnit: number;
}

function warn(warnings: string[], message: string): void {
	if (!warnings.includes(message)) warnings.push(message);
}

function clamp(value: number, min: number, max: number): number {
	return value < min ? min : value > max ? max : value;
}

function clamp01(value: number): number {
	return clamp(value, 0, 1);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
	return value as Record<string, unknown>;
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function isSpeechViseme(value: unknown): value is SpeechViseme {
	return typeof value === "string" && (SPEECH_VISEMES as readonly string[]).includes(value);
}

function isCjk(codePoint: number): boolean {
	for (const [start, end] of CJK_RANGES) {
		if (codePoint >= start && codePoint <= end) return true;
	}
	return false;
}

function classifyChar(char: string): SpeechCharKind {
	if (WHITESPACE_RE.test(char)) return "space";
	const codePoint = char.codePointAt(0) ?? 0;
	if (isCjk(codePoint)) return "cjk";
	if (PUNCTUATION_RE.test(char)) return "punctuation";
	return "speech";
}

function unitLength(kind: SpeechCharKind): number {
	switch (kind) {
		case "cjk":
			return CJK_MS_PER_CHAR;
		case "speech":
			return ASCII_MS_PER_CHAR;
		case "punctuation":
			return PUNCTUATION_PAUSE_MS;
		case "space":
			return 0;
	}
}

function buildCharUnits(text: string): SpeechCharUnit[] {
	const units: SpeechCharUnit[] = [];
	let cursor = 0;
	for (const char of text) {
		const kind = classifyChar(char);
		const length = unitLength(kind);
		units.push({ char, kind, startUnit: cursor, endUnit: cursor + length });
		cursor += length;
	}
	return units;
}

function totalUnitsOf(units: readonly SpeechCharUnit[]): number {
	return units.length === 0 ? 0 : units[units.length - 1]!.endUnit;
}

function estimateDurationMs(units: readonly SpeechCharUnit[], speed: number): number {
	const raw = clamp(totalUnitsOf(units), MIN_ESTIMATED_DURATION_MS, MAX_ESTIMATED_DURATION_MS);
	const adjusted = Math.round(raw / speed);
	return clamp(adjusted, MIN_ESTIMATED_DURATION_MS, MAX_ESTIMATED_DURATION_MS);
}

function normalizeText(
	raw: unknown,
	warnings: string[],
): { ok: true; text: string } | { ok: false; errors: string[] } {
	if (typeof raw !== "string") return { ok: false, errors: ["text must be a string"] };
	const cleaned = cleanVoiceText(raw);
	if (!cleaned) return { ok: false, errors: ["text must not be empty"] };
	const chars = Array.from(cleaned);
	if (chars.length > MAX_SPEECH_TEXT_LENGTH) {
		warn(warnings, `text exceeded ${MAX_SPEECH_TEXT_LENGTH} characters; truncated`);
		return { ok: true, text: chars.slice(0, MAX_SPEECH_TEXT_LENGTH).join("") };
	}
	return { ok: true, text: cleaned };
}

function normalizeSpeed(raw: unknown, warnings: string[]): number {
	if (raw === undefined || raw === null) return 1;
	if (!isFiniteNumber(raw)) {
		warn(warnings, "speed must be a finite number; using 1");
		return 1;
	}
	if (raw < MIN_SPEECH_SPEED) {
		warn(warnings, `speed below ${MIN_SPEECH_SPEED}; clamped to ${MIN_SPEECH_SPEED}`);
		return MIN_SPEECH_SPEED;
	}
	if (raw > MAX_SPEECH_SPEED) {
		warn(warnings, `speed above ${MAX_SPEECH_SPEED}; clamped to ${MAX_SPEECH_SPEED}`);
		return MAX_SPEECH_SPEED;
	}
	return raw;
}

function normalizeStartMs(raw: unknown, warnings: string[]): number {
	if (raw === undefined || raw === null) return 0;
	if (!isFiniteNumber(raw)) {
		warn(warnings, "startMs must be a finite number; using 0");
		return 0;
	}
	const rounded = Math.round(raw);
	if (rounded < 0) {
		warn(warnings, "startMs must be >= 0; clamped to 0");
		return 0;
	}
	return rounded === 0 ? 0 : rounded;
}

function normalizeDurationMs(
	raw: unknown,
	units: readonly SpeechCharUnit[],
	speed: number,
	warnings: string[],
): { durationMs: number; estimated: boolean } {
	if (raw === undefined || raw === null) {
		return { durationMs: estimateDurationMs(units, speed), estimated: true };
	}
	if (!isFiniteNumber(raw)) {
		warn(warnings, "durationMs must be a finite number; estimated from text");
		return { durationMs: estimateDurationMs(units, speed), estimated: true };
	}
	const rounded = Math.round(raw);
	if (rounded < MIN_SPEECH_DURATION_MS) {
		warn(warnings, `durationMs below ${MIN_SPEECH_DURATION_MS}; clamped to ${MIN_SPEECH_DURATION_MS}`);
		return { durationMs: MIN_SPEECH_DURATION_MS, estimated: false };
	}
	if (rounded > MAX_SPEECH_DURATION_MS) {
		warn(warnings, `durationMs above ${MAX_SPEECH_DURATION_MS}; clamped to ${MAX_SPEECH_DURATION_MS}`);
		return { durationMs: MAX_SPEECH_DURATION_MS, estimated: false };
	}
	return { durationMs: rounded, estimated: false };
}

function mapUnit(bounds: TimelineBounds, unitOffset: number): number {
	if (bounds.totalUnits <= 0) return bounds.startMs;
	const offset = Math.round((unitOffset / bounds.totalUnits) * bounds.durationMs);
	return clamp(bounds.startMs + offset, bounds.startMs, bounds.endMs);
}

function estimateViseme(char: string, kind: SpeechCharKind): { viseme: SpeechViseme; weight: number } | undefined {
	if (kind === "space") return undefined;
	if (kind === "punctuation") return { viseme: "sil", weight: 0.35 };
	const codePoint = char.codePointAt(0) ?? 0;
	if (kind === "cjk") {
		return { viseme: CJK_VISEME_CYCLE[codePoint % CJK_VISEME_CYCLE.length]!, weight: 0.9 };
	}
	const lower = char.toLowerCase();
	const vowel = VOWEL_VISEMES[lower];
	if (vowel) return { viseme: vowel, weight: 1 };
	if (ASCII_LETTER_RE.test(lower)) {
		let viseme: SpeechViseme = "ih";
		if ("bmp".includes(lower)) viseme = "ou";
		else if ("fv".includes(lower)) viseme = "ee";
		else if ("wq".includes(lower)) viseme = "ou";
		return { viseme, weight: viseme === "ou" ? 0.8 : 0.75 };
	}
	// Digits, accented letters and other symbols still get a stable mouth shape.
	return { viseme: CJK_VISEME_CYCLE[codePoint % CJK_VISEME_CYCLE.length]!, weight: 0.65 };
}

function dedupeVisemes(events: SpeechVisemeEvent[], warnings: string[]): SpeechVisemeEvent[] {
	events.sort((left, right) => left.atMs - right.atMs);
	const seen = new Set<string>();
	const output: SpeechVisemeEvent[] = [];
	for (const event of events) {
		const key = `${event.atMs}:${event.viseme}`;
		if (seen.has(key)) continue;
		seen.add(key);
		output.push(event);
	}
	if (output.length > MAX_SPEECH_VISEMES) {
		warn(warnings, `visemes truncated to ${MAX_SPEECH_VISEMES} events`);
		return output.slice(0, MAX_SPEECH_VISEMES);
	}
	return output;
}

function deriveVisemes(units: readonly SpeechCharUnit[], bounds: TimelineBounds): SpeechVisemeEvent[] {
	const events: SpeechVisemeEvent[] = [];
	for (const unit of units) {
		const estimated = estimateViseme(unit.char, unit.kind);
		if (!estimated) continue;
		events.push({ atMs: mapUnit(bounds, unit.startUnit), viseme: estimated.viseme, weight: estimated.weight });
	}
	return dedupeVisemes(events, bounds.warnings);
}

function normalizeVisemes(raw: readonly unknown[], bounds: TimelineBounds): SpeechVisemeEvent[] {
	const events: SpeechVisemeEvent[] = [];
	let dropped = 0;
	let badWeights = 0;
	for (const entry of raw) {
		const record = asRecord(entry);
		if (!record || !isSpeechViseme(record.viseme) || !isFiniteNumber(record.atMs)) {
			dropped += 1;
			continue;
		}
		const event: SpeechVisemeEvent = {
			atMs: clamp(Math.round(record.atMs), bounds.startMs, bounds.endMs),
			viseme: record.viseme,
		};
		if (isFiniteNumber(record.weight)) event.weight = clamp01(record.weight);
		else if (record.weight !== undefined && record.weight !== null) badWeights += 1;
		events.push(event);
	}
	if (dropped > 0) {
		warn(bounds.warnings, `visemes: ignored ${dropped} malformed entr${dropped === 1 ? "y" : "ies"}`);
	}
	if (badWeights > 0) {
		warn(bounds.warnings, `visemes: ignored ${badWeights} malformed weight value${badWeights === 1 ? "" : "s"}`);
	}
	return dedupeVisemes(events, bounds.warnings);
}

function tokenize(units: readonly SpeechCharUnit[]): WordToken[] {
	const tokens: WordToken[] = [];
	let chars: string[] = [];
	let startUnit = 0;
	let endUnit = 0;
	const flush = (): void => {
		if (chars.length === 0) return;
		tokens.push({ text: chars.join(""), startUnit, endUnit });
		chars = [];
	};
	for (const unit of units) {
		if (unit.kind === "cjk") {
			flush();
			tokens.push({ text: unit.char, startUnit: unit.startUnit, endUnit: unit.endUnit });
			continue;
		}
		if (unit.kind === "speech") {
			if (chars.length === 0) startUnit = unit.startUnit;
			endUnit = unit.endUnit;
			chars.push(unit.char);
			continue;
		}
		flush();
	}
	flush();
	return tokens;
}

function deriveWords(units: readonly SpeechCharUnit[], bounds: TimelineBounds): SpeechWordTiming[] {
	const tokens = tokenize(units);
	if (tokens.length > MAX_SPEECH_WORDS) {
		warn(bounds.warnings, `words truncated to ${MAX_SPEECH_WORDS} entries`);
	}
	const words: SpeechWordTiming[] = [];
	const count = Math.min(tokens.length, MAX_SPEECH_WORDS);
	for (let index = 0; index < count; index++) {
		const token = tokens[index]!;
		const startMs = mapUnit(bounds, token.startUnit);
		let endMs = mapUnit(bounds, token.endUnit);
		if (endMs <= startMs && startMs < bounds.endMs) endMs = Math.min(startMs + 1, bounds.endMs);
		words.push({ text: token.text, startMs, endMs });
	}
	return words;
}

function normalizeWords(raw: readonly unknown[], bounds: TimelineBounds): SpeechWordTiming[] {
	const words: SpeechWordTiming[] = [];
	let invalid = 0;
	let badEmphasis = 0;
	let badPitch = 0;
	for (const entry of raw) {
		const record = asRecord(entry);
		const rawText = record?.text;
		const text = typeof rawText === "string" ? cleanVoiceText(rawText) : "";
		if (
			!record ||
			!text ||
			!isFiniteNumber(record.startMs) ||
			!isFiniteNumber(record.endMs)
		) {
			invalid += 1;
			continue;
		}
		const startMs = clamp(
			Math.round(Math.min(record.startMs, record.endMs)),
			bounds.startMs,
			bounds.endMs,
		);
		const endMs = clamp(
			Math.round(Math.max(record.startMs, record.endMs)),
			bounds.startMs,
			bounds.endMs,
		);
		if (endMs <= startMs) {
			invalid += 1;
			continue;
		}
		const word: SpeechWordTiming = { text, startMs, endMs };
		if (isFiniteNumber(record.emphasis)) word.emphasis = clamp01(record.emphasis);
		else if (record.emphasis !== undefined && record.emphasis !== null) badEmphasis += 1;
		if (isFiniteNumber(record.pitch)) word.pitch = clamp(record.pitch, -1, 1);
		else if (record.pitch !== undefined && record.pitch !== null) badPitch += 1;
		words.push(word);
	}
	if (invalid > 0) {
		warn(bounds.warnings, `words: ignored ${invalid} malformed entr${invalid === 1 ? "y" : "ies"}`);
	}
	if (badEmphasis > 0) {
		warn(bounds.warnings, `words: ignored ${badEmphasis} malformed emphasis value${badEmphasis === 1 ? "" : "s"}`);
	}
	if (badPitch > 0) {
		warn(bounds.warnings, `words: ignored ${badPitch} malformed pitch value${badPitch === 1 ? "" : "s"}`);
	}
	words.sort((left, right) => left.startMs - right.startMs || left.endMs - right.endMs);
	if (words.length > MAX_SPEECH_WORDS) {
		warn(bounds.warnings, `words truncated to ${MAX_SPEECH_WORDS} entries`);
		return words.slice(0, MAX_SPEECH_WORDS);
	}
	return words;
}

function derivePauses(units: readonly SpeechCharUnit[], bounds: TimelineBounds): SpeechTimeRange[] {
	const pauses: SpeechTimeRange[] = [];
	let punctuationCount = 0;
	for (const unit of units) {
		if (unit.kind !== "punctuation") continue;
		punctuationCount += 1;
		const startMs = mapUnit(bounds, unit.startUnit);
		const endMs = mapUnit(bounds, unit.endUnit);
		if (endMs <= startMs) continue;
		if (pauses.length < MAX_SPEECH_PAUSES) pauses.push({ startMs, endMs });
	}
	if (punctuationCount > MAX_SPEECH_PAUSES) {
		warn(bounds.warnings, `pauses truncated to ${MAX_SPEECH_PAUSES} entries`);
	}
	return pauses;
}

function normalizePauses(raw: readonly unknown[], bounds: TimelineBounds): SpeechTimeRange[] {
	const pauses: SpeechTimeRange[] = [];
	let invalid = 0;
	for (const entry of raw) {
		const record = asRecord(entry);
		if (!record || !isFiniteNumber(record.startMs) || !isFiniteNumber(record.endMs)) {
			invalid += 1;
			continue;
		}
		const startMs = clamp(
			Math.round(Math.min(record.startMs, record.endMs)),
			bounds.startMs,
			bounds.endMs,
		);
		const endMs = clamp(
			Math.round(Math.max(record.startMs, record.endMs)),
			bounds.startMs,
			bounds.endMs,
		);
		if (endMs <= startMs) {
			invalid += 1;
			continue;
		}
		pauses.push({ startMs, endMs });
	}
	if (invalid > 0) {
		warn(bounds.warnings, `pauses: ignored ${invalid} malformed entr${invalid === 1 ? "y" : "ies"}`);
	}
	pauses.sort((left, right) => left.startMs - right.startMs || left.endMs - right.endMs);
	const deduped: SpeechTimeRange[] = [];
	for (const pause of pauses) {
		const previous = deduped[deduped.length - 1];
		if (previous && previous.startMs === pause.startMs && previous.endMs === pause.endMs) continue;
		deduped.push(pause);
	}
	if (deduped.length > MAX_SPEECH_PAUSES) {
		warn(bounds.warnings, `pauses truncated to ${MAX_SPEECH_PAUSES} entries`);
		return deduped.slice(0, MAX_SPEECH_PAUSES);
	}
	return deduped;
}

function deriveSentenceEnds(units: readonly SpeechCharUnit[], bounds: TimelineBounds): number[] {
	const ends: number[] = [];
	for (const unit of units) {
		if (unit.kind !== "punctuation" || !SENTENCE_END_RE.test(unit.char)) continue;
		ends.push(mapUnit(bounds, unit.endUnit));
	}
	return dedupeNumbers(ends);
}

function dedupeNumbers(values: readonly number[]): number[] {
	const sorted = [...values].sort((left, right) => left - right);
	const output: number[] = [];
	for (const value of sorted) {
		if (output.length === 0 || output[output.length - 1] !== value) output.push(value);
	}
	return output;
}

function normalizeSentenceEnds(raw: readonly unknown[], bounds: TimelineBounds): number[] {
	const ends: number[] = [];
	let invalid = 0;
	for (const entry of raw) {
		if (!isFiniteNumber(entry)) {
			invalid += 1;
			continue;
		}
		ends.push(clamp(Math.round(entry), bounds.startMs, bounds.endMs));
	}
	if (invalid > 0) {
		warn(bounds.warnings, `sentenceEnds: ignored ${invalid} malformed entr${invalid === 1 ? "y" : "ies"}`);
	}
	return dedupeNumbers(ends);
}

function normalizeEnvelope(raw: readonly unknown[], warnings: string[]): number[] {
	if (raw.length > MAX_SPEECH_ENVELOPE_SAMPLES) {
		warn(warnings, `audioEnvelope truncated to ${MAX_SPEECH_ENVELOPE_SAMPLES} samples`);
	}
	const length = Math.min(raw.length, MAX_SPEECH_ENVELOPE_SAMPLES);
	const samples: number[] = new Array(length);
	let invalid = 0;
	for (let index = 0; index < length; index++) {
		const value = raw[index];
		if (isFiniteNumber(value)) samples[index] = clamp01(value);
		else {
			invalid += 1;
			samples[index] = 0;
		}
	}
	if (invalid > 0) {
		warn(
			warnings,
			`audioEnvelope: replaced ${invalid} non-finite sample${invalid === 1 ? "" : "s"} with 0`,
		);
	}
	return samples;
}

function normalizeEnvelopeStep(raw: unknown, warnings: string[]): number {
	if (raw === undefined || raw === null) return DEFAULT_ENVELOPE_STEP_MS;
	if (!isFiniteNumber(raw)) {
		warn(warnings, `envelopeStepMs must be a finite number; using ${DEFAULT_ENVELOPE_STEP_MS}`);
		return DEFAULT_ENVELOPE_STEP_MS;
	}
	const rounded = Math.round(raw);
	if (rounded < MIN_ENVELOPE_STEP_MS) {
		warn(warnings, `envelopeStepMs below ${MIN_ENVELOPE_STEP_MS}; clamped to ${MIN_ENVELOPE_STEP_MS}`);
		return MIN_ENVELOPE_STEP_MS;
	}
	if (rounded > MAX_ENVELOPE_STEP_MS) {
		warn(warnings, `envelopeStepMs above ${MAX_ENVELOPE_STEP_MS}; clamped to ${MAX_ENVELOPE_STEP_MS}`);
		return MAX_ENVELOPE_STEP_MS;
	}
	return rounded;
}

/**
 * Build a normalized speech timeline from untrusted input.
 *
 * Required: `text` (a non-empty string, truncated to 4000 characters).
 * Optional fields are clamped to documented ranges; a malformed optional field
 * is reported as a warning and either ignored or derived from the text.
 * `estimated` is true when `durationMs` was estimated from the text.
 */
export function buildSpeechTimeline(input: unknown): BuildSpeechTimelineResult {
	const record = asRecord(input);
	if (!record) {
		return { ok: false, reason: "invalid_input", errors: ["timeline input must be an object"] };
	}
	const warnings: string[] = [];
	const normalizedText = normalizeText(record.text, warnings);
	if (!normalizedText.ok) {
		return { ok: false, reason: "invalid_text", errors: normalizedText.errors };
	}

	const text = normalizedText.text;
	const units = buildCharUnits(text);
	const speed = normalizeSpeed(record.speed, warnings);
	const startMs = normalizeStartMs(record.startMs, warnings);
	const duration = normalizeDurationMs(record.durationMs, units, speed, warnings);
	const bounds: TimelineBounds = {
		startMs,
		endMs: startMs + duration.durationMs,
		durationMs: duration.durationMs,
		totalUnits: totalUnitsOf(units),
		warnings,
	};

	const timeline: SpeechTimeline = { text, startMs, durationMs: duration.durationMs };

	let visemes: SpeechVisemeEvent[];
	if (Array.isArray(record.visemes)) {
		visemes = normalizeVisemes(record.visemes, bounds);
	} else {
		if (record.visemes !== undefined && record.visemes !== null) {
			warn(warnings, "visemes must be an array; estimated from text");
		}
		visemes = deriveVisemes(units, bounds);
	}
	timeline.visemes = visemes;

	let words: SpeechWordTiming[];
	if (Array.isArray(record.words)) {
		words = normalizeWords(record.words, bounds);
	} else {
		if (record.words !== undefined && record.words !== null) {
			warn(warnings, "words must be an array; derived from text");
		}
		words = deriveWords(units, bounds);
	}
	timeline.words = words;

	let pauses: SpeechTimeRange[];
	if (Array.isArray(record.pauses)) {
		pauses = normalizePauses(record.pauses, bounds);
	} else {
		if (record.pauses !== undefined && record.pauses !== null) {
			warn(warnings, "pauses must be an array; derived from text");
		}
		pauses = derivePauses(units, bounds);
	}
	timeline.pauses = pauses;

	let sentenceEnds: number[];
	if (Array.isArray(record.sentenceEnds)) {
		sentenceEnds = normalizeSentenceEnds(record.sentenceEnds, bounds);
	} else {
		if (record.sentenceEnds !== undefined && record.sentenceEnds !== null) {
			warn(warnings, "sentenceEnds must be an array; derived from text");
		}
		sentenceEnds = deriveSentenceEnds(units, bounds);
	}
	timeline.sentenceEnds = sentenceEnds;

	if (Array.isArray(record.audioEnvelope)) {
		timeline.audioEnvelope = normalizeEnvelope(record.audioEnvelope, warnings);
		timeline.envelopeStepMs = normalizeEnvelopeStep(record.envelopeStepMs, warnings);
	} else {
		if (record.audioEnvelope !== undefined && record.audioEnvelope !== null) {
			warn(warnings, "audioEnvelope must be an array; ignored");
		}
		if (record.envelopeStepMs !== undefined && record.envelopeStepMs !== null) {
			timeline.envelopeStepMs = normalizeEnvelopeStep(record.envelopeStepMs, warnings);
		}
	}

	return { ok: true, timeline, estimated: duration.estimated, warnings };
}
